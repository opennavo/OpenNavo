package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/opennavo/opennavo/server/internal/domain"
	"github.com/opennavo/opennavo/server/internal/facts"
	"gorm.io/gorm"
)

type BackgroundOwner struct {
	PackageID              int64
	Kind, Phase, SourceURL string
	CheckedAt              time.Time
	Developer              *string
	Visible                bool
}

func (s *Store) BackgroundLabels(ctx context.Context, q string, current, size int) ([]string, int64, error) {
	labels := []string{}
	var total int64
	where := ` FROM background_items b WHERE octet_length(b.label) BETWEEN 1 AND 255 AND b.label=btrim(b.label) AND b.label !~ $label$[/\\#[:cntrl:]]$label$ AND position(chr(63) in b.label)=0 AND b.label ILIKE '%'||?||'%' AND EXISTS(SELECT 1 FROM background_item_packages x JOIN packages p ON p.id=x.package_id LEFT JOIN package_meta m ON m.package_id=p.id WHERE NOT COALESCE(m.private,false) AND x.label=b.label AND p.kind='cask' AND p.removed_at IS NULL)`
	if err := s.DB.WithContext(ctx).Raw("SELECT count(*)"+where, q).Scan(&total).Error; err != nil {
		return nil, 0, err
	}
	if total == 0 || int64((current-1)*size) >= total {
		return labels, total, nil
	}
	// Group before pagination in a single pass over background_item_packages, using the same
	// visible, trimmed developer values returned by the detail service.
	err := s.DB.WithContext(ctx).Raw(`WITH owners AS (
 SELECT x.label,
  count(DISTINCT NULLIF(btrim(m.developer),'')) FILTER (WHERE NOT COALESCE(m.hidden,false)) AS developer_count,
  min(NULLIF(btrim(m.developer),'') COLLATE "C") FILTER (WHERE NOT COALESCE(m.hidden,false)) AS developer
 FROM background_item_packages x
 JOIN packages p ON p.id=x.package_id
 LEFT JOIN package_meta m ON m.package_id=p.id
 WHERE NOT COALESCE(m.private,false) AND p.kind='cask' AND p.removed_at IS NULL
 GROUP BY x.label
)
SELECT b.label
FROM background_items b
JOIN owners o ON o.label=b.label
WHERE octet_length(b.label) BETWEEN 1 AND 255 AND b.label=btrim(b.label) AND b.label !~ $label$[/\\#[:cntrl:]]$label$ AND position(chr(63) in b.label)=0 AND b.label ILIKE '%'||?||'%'
ORDER BY CASE WHEN o.developer_count=0 THEN 2 WHEN o.developer_count>1 THEN 1 ELSE 0 END,
 CASE WHEN o.developer_count=1 THEN lower(o.developer) ELSE '' END COLLATE "C",
 CASE WHEN o.developer_count=1 THEN o.developer ELSE '' END COLLATE "C",lower(b.label) COLLATE "C",b.label COLLATE "C"
LIMIT ? OFFSET ?`, q, size, (current-1)*size).Scan(&labels).Error
	return labels, total, err
}

func (s *Store) BackgroundOwners(ctx context.Context, label string) ([]BackgroundOwner, error) {
	byLabel, err := s.BackgroundOwnersByLabels(ctx, []string{label})
	if err != nil {
		return nil, err
	}
	if rows, ok := byLabel[label]; ok {
		return rows, nil
	}
	return []BackgroundOwner{}, nil
}

func (s *Store) BackgroundOwnersByLabels(ctx context.Context, labels []string) (map[string][]BackgroundOwner, error) {
	out := make(map[string][]BackgroundOwner, len(labels))
	if len(labels) == 0 {
		return out, nil
	}
	var rows []struct {
		Label string
		BackgroundOwner
	}
	err := s.DB.WithContext(ctx).Raw(`SELECT x.label,x.package_id,x.kind,x.phase,x.source_url,p.homebrew_checked_at AS checked_at,m.developer,NOT COALESCE(m.hidden,false) AS visible FROM background_item_packages x JOIN packages p ON p.id=x.package_id LEFT JOIN package_meta m ON m.package_id=p.id WHERE NOT COALESCE(m.private,false) AND x.label IN ? AND p.kind='cask' AND p.removed_at IS NULL ORDER BY x.label,x.package_id,x.kind,x.phase`, labels).Scan(&rows).Error
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		out[row.Label] = append(out[row.Label], row.BackgroundOwner)
	}
	return out, nil
}

func (s *Store) BackgroundReadyLocales(ctx context.Context, label string, now time.Time) ([]string, error) {
	byLabel, err := s.BackgroundReadyLocalesByLabels(ctx, []string{label}, now)
	if err != nil {
		return nil, err
	}
	if locales, ok := byLabel[label]; ok {
		return locales, nil
	}
	return []string{}, nil
}

func (s *Store) BackgroundReadyLocalesByLabels(ctx context.Context, labels []string, now time.Time) (map[string][]string, error) {
	out := make(map[string][]string, len(labels))
	if len(labels) == 0 {
		return out, nil
	}
	var rows []struct {
		Label    string
		Locale   string
		Evidence json.RawMessage
	}
	if err := s.DB.WithContext(ctx).Raw(`SELECT label,locale,evidence FROM background_item_content WHERE label IN ? AND btrim(description)<>'' ORDER BY label,locale COLLATE "C"`, labels).Scan(&rows).Error; err != nil {
		return nil, err
	}
	for _, row := range rows {
		var proof facts.Proof
		if json.Unmarshal(row.Evidence, &proof) == nil && proof.At(now).Status == "verified" {
			out[row.Label] = append(out[row.Label], row.Locale)
		}
	}
	return out, nil
}

func (s *Store) BackgroundContent(ctx context.Context, label, locale string) (*facts.BackgroundContent, error) {
	byLabel, err := s.BackgroundContentsByLabels(ctx, []string{label}, locale)
	if err != nil {
		return nil, err
	}
	return byLabel[label], nil
}

func (s *Store) BackgroundContentsByLabels(ctx context.Context, labels []string, locale string) (map[string]*facts.BackgroundContent, error) {
	out := make(map[string]*facts.BackgroundContent, len(labels))
	if len(labels) == 0 {
		return out, nil
	}
	var rows []struct {
		Label, Locale, Description, ItemType string
		CommonPaths, Evidence                []byte
	}
	err := s.DB.WithContext(ctx).Raw(`SELECT DISTINCT ON (label) label,locale,description,item_type,common_paths,evidence FROM background_item_content WHERE label IN ? AND locale IN (?,'en-US') ORDER BY label,(locale=?) DESC`, labels, locale, locale).Scan(&rows).Error
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		if row.Locale == "" {
			continue
		}
		content := &facts.BackgroundContent{Locale: row.Locale, Description: row.Description, ItemType: row.ItemType}
		if err = json.Unmarshal(row.CommonPaths, &content.CommonPaths); err != nil {
			return nil, err
		}
		if err = json.Unmarshal(row.Evidence, &content.Evidence); err != nil {
			return nil, err
		}
		out[row.Label] = content
	}
	return out, nil
}
func (s *Store) SaveBackgroundContent(ctx context.Context, label string, v facts.BackgroundContent) error {
	if v.Locale == "zh-Hant" {
		return domain.Rejected("derived_locale_read_only:zh-Hant:zh-CN")
	}

	var exists bool
	if err := s.DB.WithContext(ctx).Raw("SELECT EXISTS(SELECT 1 FROM background_item_packages WHERE label=?)", label).Scan(&exists).Error; err != nil {
		return err
	}
	if !exists {
		return gorm.ErrRecordNotFound
	}
	paths, err := json.Marshal(v.CommonPaths)
	if err != nil {
		return err
	}
	proof, err := json.Marshal(v.Evidence)
	if err != nil {
		return err
	}
	if err := s.DB.WithContext(ctx).Exec(`INSERT INTO background_item_content(label,locale,description,item_type,common_paths,evidence) VALUES(?,?,?,?,?::jsonb,?::jsonb)
 ON CONFLICT(label,locale) DO UPDATE SET description=EXCLUDED.description,item_type=EXCLUDED.item_type,common_paths=EXCLUDED.common_paths,evidence=EXCLUDED.evidence`, label, v.Locale, v.Description, v.ItemType, string(paths), string(proof)).Error; err != nil {
		return err
	}
	if v.Locale == "zh-CN" {
		return s.deriveAuxiliaryTraditional(ctx, "background_item", label)
	}
	return nil
}
