package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/opennavo/opennavo/server/internal/facts"
	"github.com/opennavo/opennavo/server/internal/homebrew"
)

func (s *Store) VersionRequirements(ctx context.Context, id int64, version string, now time.Time) ([]facts.Requirement, error) {
	byVersion, err := s.VersionRequirementsBatch(ctx, id, []string{version}, now)
	if err != nil {
		return nil, err
	}
	if rows, ok := byVersion[version]; ok {
		return rows, nil
	}
	return []facts.Requirement{}, nil
}

func (s *Store) VersionRequirementsBatch(ctx context.Context, id int64, versions []string, now time.Time) (map[string][]facts.Requirement, error) {
	result := make(map[string][]facts.Requirement, len(versions))
	if len(versions) == 0 {
		return result, nil
	}
	unique := make([]string, 0, len(versions))
	for _, version := range versions {
		if _, seen := result[version]; !seen {
			result[version] = []facts.Requirement{}
			unique = append(unique, version)
		}
	}
	var snapshots []struct {
		AppVersion string
		Platforms  []byte
		SourceURL  string
		CheckedAt  time.Time
	}
	err := s.DB.WithContext(ctx).Raw(`SELECT r.app_version,r.platforms,r.source_url,
 CASE WHEN p.version=r.app_version OR EXISTS(SELECT 1 FROM jsonb_array_elements(COALESCE(p.dependencies->'platforms','[]')) v WHERE v->>'version'=r.app_version)
 THEN p.homebrew_checked_at ELSE r.checked_at END AS checked_at
 FROM package_version_requirements r JOIN packages p ON p.id=r.package_id WHERE r.package_id=? AND r.app_version IN ?`, id, unique).Scan(&snapshots).Error
	if err != nil {
		return nil, err
	}
	for _, snapshot := range snapshots {
		if len(snapshot.Platforms) == 0 {
			continue
		}
		var platforms []homebrew.CaskPlatform
		if err = json.Unmarshal(snapshot.Platforms, &platforms); err != nil {
			return nil, err
		}
		result[snapshot.AppVersion] = facts.Requirements(platforms, facts.NewProof(snapshot.SourceURL, snapshot.CheckedAt, facts.StaleAfter, "verified", now))
	}
	records, err := s.FactRecords(ctx, id)
	if err != nil {
		return nil, err
	}
	for _, r := range records {
		if r.Kind != "compatibility" {
			continue
		}
		var v facts.Compatibility
		if json.Unmarshal(r.Value, &v) == nil {
			if _, wanted := result[v.AppVersion]; wanted && v.Validate() == nil {
				result[v.AppVersion] = append(result[v.AppVersion], v.Requirement(r.Evidence.At(now)))
			}
		}
	}
	legacy, _, err := s.PackageFacts(ctx, id)
	if err != nil {
		return nil, err
	}
	// A chip-unknown bound with no recorded app version applies to the requested version.
	// A bound recorded for a different version stays off this version's list.
	if m := legacy.Macos; m != nil && m.Shown() {
		status := m.Status
		if len(facts.Conflicts(m, legacy.Homebrew)) > 0 {
			status = "needs_review"
		}
		proof := facts.NewProof(m.SourceURL, m.VerifiedAt, facts.StaleAfter, status, now)
		for _, version := range unique {
			if (m.AppVersion != nil && *m.AppVersion == version) || (facts.UnknownOnly(m.Ranges) && m.AppVersion == nil) {
				shown := version
				if m.AppVersion != nil {
					shown = *m.AppVersion
				}
				for _, r := range m.Ranges {
					result[version] = append(result[version], r.Requirement(shown, proof))
				}
			}
		}
	}
	return result, nil
}
