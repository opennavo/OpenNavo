package catalog

import (
	"context"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/opennavo/opennavo/server/gen/publicapi"
	"github.com/opennavo/opennavo/server/internal/domain"
	"github.com/opennavo/opennavo/server/internal/facts"
	"github.com/opennavo/opennavo/server/internal/seo"
	"github.com/opennavo/opennavo/server/internal/store"
	"gorm.io/gorm"
)

func (s *PublicService) BackgroundItem(ctx context.Context, label, locale string) (map[string]any, error) {
	if !facts.ValidBackgroundLabel(label) {
		return nil, domain.Validation()
	}
	settings, err := s.Store.SEOSettings(ctx)
	if err != nil {
		return nil, err
	}
	return s.backgroundItem(ctx, label, locale, settings.Settings.Pages.OpenLocales)
}

// backgroundItem is one label's page. It is indexable only in a language open for indexing (open, the
// pages.openLocales list), with a verified description in that language and a catalog app still declaring
// it; closed languages are left out of its locales too.
func (s *PublicService) backgroundItem(ctx context.Context, label, locale string, open []string) (map[string]any, error) {
	owners, err := s.Store.BackgroundOwners(ctx, label)
	if err != nil {
		return nil, err
	}
	if len(owners) == 0 {
		return nil, notFound(gorm.ErrRecordNotFound)
	}
	visibleIDs := collectVisibleOwnerIDs(owners)
	summaries, err := s.SummariesByID(ctx, visibleIDs, locale)
	if err != nil {
		return nil, err
	}
	now := s.now()
	content, err := s.Store.BackgroundContent(ctx, label, locale)
	if err != nil {
		return nil, err
	}
	var ready []string
	if hasFreshBackgroundOwner(owners, summaries, now) {
		ready, err = s.Store.BackgroundReadyLocales(ctx, label, now)
		if err != nil {
			return nil, err
		}
	}
	return formatBackgroundItem(label, locale, open, now, owners, summaries, content, ready), nil
}

func collectVisibleOwnerIDs(owners []store.BackgroundOwner) []int64 {
	visibleIDs := []int64{}
	seen := map[int64]bool{}
	for _, row := range owners {
		if row.Visible && !seen[row.PackageID] {
			seen[row.PackageID] = true
			visibleIDs = append(visibleIDs, row.PackageID)
		}
	}
	return visibleIDs
}

func hasFreshBackgroundOwner(owners []store.BackgroundOwner, summaries map[int64]publicapi.PackageSummary, now time.Time) bool {
	for _, row := range owners {
		if _, ok := summaries[row.PackageID]; ok && row.Visible {
			if facts.NewProof(row.SourceURL, row.CheckedAt, facts.StaleAfter, "verified", now).Status == "verified" {
				return true
			}
		}
	}
	return false
}

func formatBackgroundItem(label, locale string, open []string, now time.Time, owners []store.BackgroundOwner, summaries map[int64]publicapi.PackageSummary, content *facts.BackgroundContent, ready []string) map[string]any {
	ids := []int64{}
	apps := []any{}
	developers := []string{}
	freshOwner := false
	for _, row := range owners {
		if !slices.Contains(ids, row.PackageID) {
			ids = append(ids, row.PackageID)
		}
		pkg, ok := summaries[row.PackageID]
		if !ok || !row.Visible {
			continue
		}
		proof := facts.NewProof(row.SourceURL, row.CheckedAt, facts.StaleAfter, "verified", now)
		freshOwner = freshOwner || proof.Status == "verified"
		apps = append(apps, map[string]any{"package": pkg, "kind": row.Kind, "phase": row.Phase, "evidence": proof, "uninstallUrl": "opennavo://uninstall/" + pkg.Token + "?preview=1"})
		if row.Developer != nil {
			developer := strings.TrimSpace(*row.Developer)
			if developer != "" && !slices.Contains(developers, developer) {
				developers = append(developers, developer)
			}
		}
	}
	slices.Sort(developers)
	indexable := false
	if content != nil {
		content.Evidence = content.Evidence.At(now)
		indexable = strings.TrimSpace(content.Description) != "" && content.Evidence.Status == "verified" && content.Locale == locale && freshOwner && seo.LocaleOpen(open, locale)
	}
	// The label's hreflang candidates: ready languages that are open for indexing.
	locales := []string{}
	if freshOwner {
		for _, code := range ready {
			if seo.LocaleOpen(open, code) {
				locales = append(locales, code)
			}
		}
	}
	return map[string]any{"label": label, "apps": apps, "developers": developers, "shared": len(ids) > 1, "ownership": "declared_candidates", "identityChecks": []string{"signature", "path", "version"}, "content": content, "indexable": indexable, "locales": locales, "startupUrl": "opennavo://startup?" + url.Values{"label": {label}}.Encode()}
}

func (s *PublicService) BackgroundItems(ctx context.Context, q, locale string, current, size int) (map[string]any, error) {
	if !ValidPage(current, size, 100) || len(q) > 255 {
		return nil, domain.Validation()
	}
	labels, total, err := s.Store.BackgroundLabels(ctx, q, current, size)
	if err != nil {
		return nil, err
	}
	if len(labels) == 0 {
		return map[string]any{"current": current, "size": size, "total": total, "records": []any{}}, nil
	}
	settings, err := s.Store.SEOSettings(ctx)
	if err != nil {
		return nil, err
	}
	ownersByLabel, err := s.Store.BackgroundOwnersByLabels(ctx, labels)
	if err != nil {
		return nil, err
	}
	visibleIDs := []int64{}
	seenIDs := map[int64]bool{}
	for _, label := range labels {
		owners := ownersByLabel[label]
		if len(owners) == 0 {
			return nil, notFound(gorm.ErrRecordNotFound)
		}
		for _, row := range owners {
			if row.Visible && !seenIDs[row.PackageID] {
				seenIDs[row.PackageID] = true
				visibleIDs = append(visibleIDs, row.PackageID)
			}
		}
	}
	summaries, err := s.SummariesByID(ctx, visibleIDs, locale)
	if err != nil {
		return nil, err
	}
	now := s.now()
	contentsByLabel, err := s.Store.BackgroundContentsByLabels(ctx, labels, locale)
	if err != nil {
		return nil, err
	}
	freshLabels := make([]string, 0, len(labels))
	for _, label := range labels {
		if hasFreshBackgroundOwner(ownersByLabel[label], summaries, now) {
			freshLabels = append(freshLabels, label)
		}
	}
	readyByLabel, err := s.Store.BackgroundReadyLocalesByLabels(ctx, freshLabels, now)
	if err != nil {
		return nil, err
	}
	open := settings.Settings.Pages.OpenLocales
	records := make([]any, 0, len(labels))
	for _, label := range labels {
		records = append(records, formatBackgroundItem(label, locale, open, now, ownersByLabel[label], summaries, contentsByLabel[label], readyByLabel[label]))
	}
	return map[string]any{"current": current, "size": size, "total": total, "records": records}, nil
}
