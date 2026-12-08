package catalog

import (
	"context"
	"encoding/json"
	"slices"
	"time"

	"github.com/opennavo/opennavo/server/gen/publicapi"
	"github.com/opennavo/opennavo/server/internal/cache"
	"github.com/opennavo/opennavo/server/internal/facts"
	"github.com/opennavo/opennavo/server/internal/homebrew"
	"github.com/opennavo/opennavo/server/internal/seo"
	"github.com/opennavo/opennavo/server/internal/store"
)

type cachedIssueProof struct {
	Locale string      `json:"locale"`
	Proof  facts.Proof `json:"proof"`
}

type detailCacheMeta struct {
	PackageID        int64                          `json:"packageId"`
	Policy           seo.Policy                     `json:"policy"`
	BaseFacts        seo.Facts                      `json:"baseFacts"`
	IssueProofs      []cachedIssueProof             `json:"issueProofs,omitempty"`
	IntentSwitches   []store.IntentPage             `json:"intentSwitches,omitempty"`
	UninstallContent bool                           `json:"uninstallContent,omitempty"`
	AltIntents       []store.AlternativeIntentProof `json:"altIntents,omitempty"`
}

type cachedPackageDetail struct {
	publicapi.PackageDetail
	CacheMeta *detailCacheMeta `json:"_cacheMeta,omitempty"`
}

func (m *detailCacheMeta) troubleshootingAt(now time.Time) map[string]int {
	counts := map[string]int{}
	for _, item := range m.IssueProofs {
		if item.Proof.At(now).Status == "verified" {
			counts[item.Locale]++
		}
	}
	return counts
}

func (m *detailCacheMeta) intentLocalesAt(now time.Time) map[seo.PageKind][]string {
	if !m.Policy.IntentPagesEnabled || len(m.IntentSwitches) == 0 {
		return map[seo.PageKind][]string{}
	}
	reasoned := 0
	for _, alt := range m.AltIntents {
		if alt.QualifiedAt(now) {
			reasoned++
		}
	}
	rows := []store.IndexRow{{ID: m.PackageID, Kind: m.BaseFacts.Kind}}
	contents := map[int64]map[seo.PageKind]bool{
		m.PackageID: {
			seo.PageAlternatives: reasoned >= 3,
			seo.PageUninstall:    m.UninstallContent,
		},
	}
	store.ApplyIntentSwitches(rows, m.IntentSwitches, contents)
	return rows[0].IntentLocales
}

func (s *PublicService) indexingWithMeta(ctx context.Context, p store.PublicPackage, locale string, records []facts.Record) (*publicapi.PackageIndexing, *time.Time, *detailCacheMeta, error) {
	row, found, err := s.Store.IndexRowByToken(ctx, p.Token)
	if err != nil || !found {
		return nil, nil, nil, err
	}
	settings, err := s.Store.SEOSettings(ctx)
	if err != nil {
		return nil, nil, nil, err
	}
	policy := store.IndexPolicyFromSettings(settings.Settings)
	rows := []store.IndexRow{row}
	if err := s.Store.PopulatePageNotes(ctx, rows, 1); err != nil {
		return nil, nil, nil, err
	}
	row = rows[0]
	meta := &detailCacheMeta{PackageID: row.ID, Policy: policy}
	for _, r := range records {
		if r.Kind != "issue" {
			continue
		}
		var issue facts.Issue
		if json.Unmarshal(r.Value, &issue) == nil && issue.Validate() == nil {
			meta.IssueProofs = append(meta.IssueProofs, cachedIssueProof{Locale: issue.Locale, Proof: r.Evidence})
		}
	}
	if policy.IntentPagesEnabled {
		switches, err := s.Store.IntentPages(ctx, []int64{row.ID})
		if err != nil {
			return nil, nil, nil, err
		}
		meta.IntentSwitches = switches
		if len(switches) > 0 {
			if row.Kind == "cask" {
				var artifacts homebrew.CaskArtifacts
				if err := json.Unmarshal(p.Artifacts, &artifacts); err != nil {
					return nil, nil, nil, err
				}
				meta.UninstallContent = len(facts.Uninstall(artifacts, facts.Proof{})) > 0
			}
			if slices.ContainsFunc(switches, func(sw store.IntentPage) bool { return sw.PageKind == string(seo.PageAlternatives) }) {
				altIntents, err := s.Store.AlternativeIntentProofs(ctx, row.ID)
				if err != nil {
					return nil, nil, nil, err
				}
				meta.AltIntents = altIntents
			}
		}
	}
	now := s.now()
	row.TroubleshootingIssues = meta.troubleshootingAt(now)
	row.IntentLocales = meta.intentLocalesAt(now)
	pages := packagePages(row, locale, policy)
	decision := seo.Decide(row.Facts(), policy)
	var reason *string
	if pages.Overview.Reason != "" {
		reason = &pages.Overview.Reason
	}
	merged := row.Kind == "cask"
	redirect := merged && settings.Settings.Pages.DetailsRedirect && seo.DecisionRobots(string(pages.Overview.Robots)).Index
	baseFacts := row.Facts()
	baseFacts.TroubleshootingIssues = nil
	baseFacts.IntentLocales = nil
	baseFacts.NotesPages = nil
	meta.BaseFacts = baseFacts
	return &publicapi.PackageIndexing{
		DetailsMerged:   &merged,
		DetailsRedirect: &redirect,
		Indexable:       seo.DecisionRobots(string(pages.Overview.Robots)).Index,
		Reason:          reason,
		Locales:         pages.Overview.Hreflang,
		Enforced:        decision.Enforced,
		NotesCount:      row.NotesCount,
		Pages:           pages,
	}, row.CommittedAt, meta, nil
}

func (s *PublicService) refreshIntentPagesWithMeta(ctx context.Context, token, locale string, now time.Time, d *publicapi.PackageDetail, meta *detailCacheMeta) error {
	if d.Indexing == nil {
		return nil
	}
	if meta == nil {
		return s.refreshIntentPages(ctx, token, locale, d)
	}
	f := meta.BaseFacts
	f.TroubleshootingIssues = meta.troubleshootingAt(now)
	troubleshooting := pageDecisionView(seo.DecidePage(f, seo.PageRef{Kind: seo.PageTroubleshooting, Locale: locale}, meta.Policy))
	d.Indexing.Pages.Troubleshooting = &troubleshooting
	if meta.Policy.IntentPagesEnabled {
		f.IntentLocales = meta.intentLocalesAt(now)
	}
	alternatives := pageDecisionView(seo.DecidePage(f, seo.PageRef{Kind: seo.PageAlternatives, Locale: locale}, meta.Policy))
	uninstall := pageDecisionView(seo.DecidePage(f, seo.PageRef{Kind: seo.PageUninstall, Locale: locale}, meta.Policy))
	d.Indexing.Pages.Alternatives = &alternatives
	d.Indexing.Pages.Uninstall = &uninstall
	return nil
}

func (s *PublicService) appIntegrationsEnabled(ctx context.Context) (bool, error) {
	return cache.ReadThrough(ctx, s.Cache, "c:cfg:app-integrations", 5*time.Minute, func(ctx context.Context) (bool, error) {
		return s.Store.AppIntegrationsEnabled(ctx)
	})
}

// Intent facts can expire while the detail cache is alive; do not retain an earlier admission.
func (s *PublicService) refreshIntentPages(ctx context.Context, token, locale string, d *publicapi.PackageDetail) error {
	if d.Indexing == nil {
		return nil
	}
	policy, err := s.Store.IndexPolicy(ctx)
	if err != nil {
		return err
	}
	row, found, err := s.Store.TroubleshootingIndexRow(ctx, token, s.now())
	if err != nil {
		return err
	}
	f := seo.Facts{Kind: string(d.Kind), Token: token}
	if found {
		f = row.Facts()
	}
	troubleshooting := pageDecisionView(seo.DecidePage(f, seo.PageRef{Kind: seo.PageTroubleshooting, Locale: locale}, policy))
	d.Indexing.Pages.Troubleshooting = &troubleshooting
	if policy.IntentPagesEnabled {
		row, found, err := s.Store.IndexRowByToken(ctx, token)
		if err != nil {
			return err
		}
		if found {
			rows := []store.IndexRow{row}
			if err := s.Store.PopulateIntentEligibility(ctx, rows, policy, s.WebBaseURL); err != nil {
				return err
			}
			f = rows[0].Facts()
		}
	}
	alternatives := pageDecisionView(seo.DecidePage(f, seo.PageRef{Kind: seo.PageAlternatives, Locale: locale}, policy))
	uninstall := pageDecisionView(seo.DecidePage(f, seo.PageRef{Kind: seo.PageUninstall, Locale: locale}, policy))
	d.Indexing.Pages.Alternatives = &alternatives
	d.Indexing.Pages.Uninstall = &uninstall
	return nil
}
