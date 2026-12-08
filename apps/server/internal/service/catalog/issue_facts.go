package catalog

import (
	"encoding/json"
	"time"

	"github.com/opennavo/opennavo/server/internal/facts"
)

type issueFact struct {
	facts.Issue
	Evidence facts.Proof `json:"evidence"`
}

func issueFactsFromRecords(records []facts.Record, locale string, now time.Time) []issueFact {
	localized, fallback := []issueFact{}, []issueFact{}
	for _, r := range records {
		if r.Kind != "issue" || r.Evidence.At(now).Status != "verified" {
			continue
		}
		var v facts.Issue
		if json.Unmarshal(r.Value, &v) != nil || v.Validate() != nil {
			continue
		}
		item := issueFact{Issue: v, Evidence: r.Evidence.At(now)}
		switch v.Locale {
		case locale:
			localized = append(localized, item)
		case "en-US":
			fallback = append(fallback, item)
		}
	}
	if len(localized) > 0 {
		return localized
	}
	return fallback
}
