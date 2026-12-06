package catalog

import (
	"context"
	"encoding/json"
	"time"

	"github.com/opennavo/opennavo/server/gen/publicapi"
	"github.com/opennavo/opennavo/server/internal/cache"
	pipeline "github.com/opennavo/opennavo/server/internal/changelog"
	"github.com/opennavo/opennavo/server/internal/domain"
	"github.com/opennavo/opennavo/server/internal/facts"
)

func (s *PublicService) ReleasePage(ctx context.Context, kind, token, locale string, current, size int, onlyWithNotes bool) (publicapi.ReleasePage, error) {
	s = s.cacheScope(ctx)
	out := publicapi.ReleasePage{Current: current, Size: size, Records: []publicapi.ReleaseEntry{}}
	if !ValidPage(current, size, 100) {
		return out, domain.Validation()
	}
	packageID, err := s.Store.PublicPackageID(ctx, kind, token)
	if err != nil {
		return out, notFound(err)
	}
	all, stats, err := s.cachedTimeline(ctx, packageID, kind, token, locale)
	if err != nil {
		return out, err
	}
	out.Stats = stats
	// Stats always describe the whole timeline; the notes filter only narrows the listed versions and their total.
	entries := all
	if onlyWithNotes {
		entries = make([]publicapi.ReleaseEntry, 0, len(all))
		for _, entry := range all {
			if entry.HasNotes {
				entries = append(entries, entry)
			}
		}
	}
	out.Total = len(entries)
	start, found := domain.PageOffset(current, size, int64(len(entries)))
	if found {
		out.Records = make([]publicapi.ReleaseEntry, len(entries[start:min(start+size, len(entries))]))
		copy(out.Records, entries[start:min(start+size, len(entries))])
	}
	if err := s.populateRecordCompatibility(ctx, packageID, out.Records); err != nil {
		return out, err
	}
	out.Indexing, err = s.releaseDecision(ctx, token, locale, current, size, onlyWithNotes)
	return out, err
}

// releaseOverview loads release count, cadence stats and latest release for Detail() without repeating
// PublicPackage or releaseDecision queries.
func (s *PublicService) releaseOverview(ctx context.Context, packageID int64, kind, token, locale string) (int, publicapi.ReleaseStats, *publicapi.ReleaseEntry, error) {
	all, stats, err := s.cachedTimeline(ctx, packageID, kind, token, locale)
	if err != nil {
		return 0, publicapi.ReleaseStats{}, nil, err
	}
	if len(all) == 0 {
		return 0, stats, nil, nil
	}
	records := []publicapi.ReleaseEntry{all[0]}
	if err := s.populateRecordCompatibility(ctx, packageID, records); err != nil {
		return 0, publicapi.ReleaseStats{}, nil, err
	}
	latest := records[0]
	return len(all), stats, &latest, nil
}

func (s *PublicService) cachedTimeline(ctx context.Context, packageID int64, kind, token, locale string) ([]publicapi.ReleaseEntry, publicapi.ReleaseStats, error) {
	var stats publicapi.ReleaseStats
	all, err := cache.ReadThroughCompressed(ctx, s.Cache, cache.ReleaseTimelinePrefix+kind+":"+token+":"+locale, 10*time.Minute, func(ctx context.Context) ([]publicapi.ReleaseEntry, error) {
		return s.timeline(ctx, packageID, locale)
	})
	if err != nil {
		return nil, stats, err
	}
	dates := make([]*time.Time, len(all))
	brew := make([]*time.Time, len(all))
	for i, entry := range all {
		dates[i] = entry.PublishedAt
		brew[i] = entry.BrewCommittedAt
	}
	computed := pipeline.Stats(dates, brew, s.now())
	stats.Count30d = computed.Count30d
	stats.Cadence = publicapi.ReleaseStatsCadence(computed.Cadence)
	stats.BrewLag.Compared = computed.Compared
	stats.BrewLag.EarlierCount = computed.EarlierCount
	stats.BrewLag.MedianMinutes = computed.MedianMinutes
	return all, stats, nil
}

func (s *PublicService) populateRecordCompatibility(ctx context.Context, packageID int64, records []publicapi.ReleaseEntry) error {
	if len(records) == 0 {
		return nil
	}
	now := s.now()
	versions := make([]string, len(records))
	for i := range records {
		versions[i] = records[i].Version
	}
	byVersion, err := s.Store.VersionRequirementsBatch(ctx, packageID, versions, now)
	if err != nil {
		return err
	}
	for i := range records {
		entry := &records[i]
		value := facts.SummarizeCompatibility(entry.Version, byVersion[entry.Version], now)
		raw, err := json.Marshal(value)
		if err != nil {
			return err
		}
		entry.Compatibility = &publicapi.VersionCompatibility{}
		if err := json.Unmarshal(raw, entry.Compatibility); err != nil {
			return err
		}
	}
	return nil
}

func (s *PublicService) timeline(ctx context.Context, id int64, locale string) ([]publicapi.ReleaseEntry, error) {
	return s.Store.TimelineEntries(ctx, id, locale)
}
