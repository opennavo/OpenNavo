package snapshot

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/opennavo/opennavo/server/gen/publicapi"
	"github.com/opennavo/opennavo/server/internal/cache"
	"github.com/opennavo/opennavo/server/internal/domain"
	"github.com/opennavo/opennavo/server/internal/store"
)

const linksCacheTTL = 5 * time.Minute

type LinkCatalogItem struct {
	publicapi.CatalogItem
	BundleIDs []string            `json:"bundleIds"`
	Link      *publicapi.LinkInfo `json:"link"`
}
type CatalogLinks struct {
	ETag  string            `json:"etag"`
	Items []LinkCatalogItem `json:"items"`
}

func linksCacheKey(ctx context.Context, generation int64) string {
	mode := "legacy"
	if domain.AllCatalogLocales(ctx) {
		mode = "all"
	}
	return "c:links:v1:" + mode + ":" + strconv.FormatInt(generation, 10)
}

func (s *Service) linksBackend() cache.Backend {
	if v, ok := s.Cache.(cache.Visibility); ok {
		return v.Backend
	}
	return s.Cache
}

func (s *Service) currentLinkGeneration(ctx context.Context) (int64, error) {
	if s.linkGeneration != nil {
		return s.linkGeneration(ctx)
	}
	if s.Store != nil {
		return s.Store.LinkCatalogGeneration(ctx)
	}
	return 0, nil
}

func etagMatchesHeader(ifNoneMatch, etag string) bool {
	if etag == "" {
		return false
	}
	for _, tag := range strings.Split(ifNoneMatch, ",") {
		if tag = strings.TrimSpace(tag); tag == "*" || strings.TrimPrefix(tag, "W/") == etag {
			return true
		}
	}
	return false
}

// encodeLinksCache packs "<etag>\n<gzipped json>" into one Redis value so ETag and body share one atomic
// write and one TTL, while 304 checks only inspect the header line without decompressing the body.
func encodeLinksCache(data CatalogLinks) ([]byte, error) {
	if data.ETag == "" || strings.ContainsRune(data.ETag, '\n') {
		return nil, errors.New("invalid catalog links etag")
	}
	var buf bytes.Buffer
	buf.WriteString(data.ETag)
	buf.WriteByte('\n')
	writer := gzip.NewWriter(&buf)
	if err := json.NewEncoder(writer).Encode(data); err != nil {
		_ = writer.Close()
		return nil, err
	}
	if err := writer.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func decodeLinksCacheBody(etag string, compressed []byte) (CatalogLinks, bool) {
	reader, err := gzip.NewReader(bytes.NewReader(compressed))
	if err != nil {
		return CatalogLinks{}, false
	}
	defer func() { _ = reader.Close() }()
	var data CatalogLinks
	if err := json.NewDecoder(reader).Decode(&data); err != nil || data.ETag != etag {
		return CatalogLinks{}, false
	}
	return data, true
}

// LinksIfModified scopes cache reads and refills to catalog_visibility.link_generation (a single-row
// monotonic counter bumped only by link-affecting changes), avoiding unrelated cask invalidations and
// blocking stale in-flight refills after link edits or withdrawals.
func (s *Service) LinksIfModified(ctx context.Context, ifNoneMatch *string) (CatalogLinks, string, bool, error) {
	backend := s.linksBackend()
	currentGen, genErr := s.currentLinkGeneration(ctx)
	if genErr != nil {
		backend = nil
	}
	if backend != nil {
		key := linksCacheKey(ctx, currentGen)
		if raw, err := backend.Load(ctx, key); err == nil {
			if header, compressed, ok := bytes.Cut(raw, []byte{'\n'}); ok && len(header) > 0 {
				etag := string(header)
				if ifNoneMatch != nil && etagMatchesHeader(*ifNoneMatch, etag) {
					return CatalogLinks{}, etag, true, nil
				}
				if data, valid := decodeLinksCacheBody(etag, compressed); valid {
					return data, etag, false, nil
				}
			}
		}
	}
	data, snapshotGen, err := s.loadLinks(ctx)
	if err != nil {
		return CatalogLinks{}, "", false, err
	}
	if backend != nil {
		if afterGen, afterErr := s.currentLinkGeneration(ctx); afterErr == nil && afterGen == snapshotGen {
			if encoded, encErr := encodeLinksCache(data); encErr == nil {
				_ = backend.Save(ctx, linksCacheKey(ctx, snapshotGen), encoded, linksCacheTTL)
			}
		}
	}
	if ifNoneMatch != nil && etagMatchesHeader(*ifNoneMatch, data.ETag) {
		return CatalogLinks{}, data.ETag, true, nil
	}
	return data, data.ETag, false, nil
}

func (s *Service) Links(ctx context.Context) (CatalogLinks, error) {
	data, _, _, err := s.LinksIfModified(ctx, nil)
	return data, err
}

func (s *Service) loadLinks(ctx context.Context) (CatalogLinks, int64, error) {
	if s.loadLinksFn != nil {
		return s.loadLinksFn(ctx)
	}
	result := CatalogLinks{Items: []LinkCatalogItem{}}
	var snapshotGen int64
	ctx = domain.WithLinks(ctx, true)
	err := s.Store.CatalogRead(ctx, func(view *store.Store) error {
		var err error
		snapshotGen, err = view.LinkCatalogGeneration(ctx)
		if err != nil {
			return err
		}
		links, err := view.LinkApps(ctx, true)
		if err != nil {
			return err
		}
		ids := make([]int64, 0, len(links))
		for _, link := range links {
			ids = append(ids, link.ID)
		}
		packages, err := view.PublicPackagesByID(ctx, ids, "en-US")
		if err != nil {
			return err
		}
		items, err := catalogItems(ctx, view, packages)
		if err != nil {
			return err
		}
		for i, item := range items {
			link := desktopLink(packages[i].Link, domain.AllCatalogLocales(ctx))
			if link == nil {
				continue
			}
			item.Tap = nil
			bundles := []string{}
			if packages[i].BundleIDs != nil {
				bundles = *packages[i].BundleIDs
			}
			result.Items = append(result.Items, LinkCatalogItem{CatalogItem: item, BundleIDs: bundles, Link: link})
		}
		return nil
	})
	if err != nil {
		return result, 0, err
	}
	raw, err := json.Marshal(result.Items)
	if err != nil {
		return result, 0, err
	}
	result.ETag = fmt.Sprintf(`"%x"`, sha256.Sum256(raw))
	return result, snapshotGen, nil
}

// The desktop endpoint retains the original five-price contract; unknown prices cannot be truthfully represented in
// it. Notes keep the original six languages unless the client asked for every desktop language (locales=all).
func desktopLink(input *publicapi.LinkInfo, allLocales bool) *publicapi.LinkInfo {
	if input == nil || !slices.Contains([]string{"free", "paid", "freemium", "subscription", "open_source"}, string(input.Pricing)) {
		return nil
	}
	out := *input
	if input.Notes != nil && !allLocales {
		notes := *input.Notes
		notes.DeDE, notes.FrFR, notes.ItIT, notes.ZhHant = nil, nil, nil, nil
		out.Notes = &notes
	}
	return &out
}
