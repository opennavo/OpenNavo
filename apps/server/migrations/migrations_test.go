package migrations

import (
	"io/fs"
	"regexp"
	"sort"
	"strings"
	"testing"
)

var migrationFilePattern = regexp.MustCompile(`^(\d{5})_[a-z0-9_]+\.sql$`)

func TestMigrationsStructureAndOrdering(t *testing.T) {
	entries, err := fs.ReadDir(Files, ".")
	if err != nil {
		t.Fatalf("read embedded migrations: %v", err)
	}
	var names []string
	for _, entry := range entries {
		if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".sql") {
			names = append(names, entry.Name())
		}
	}
	if len(names) == 0 {
		t.Fatal("expected embedded SQL migrations")
	}
	sort.Strings(names)
	seen := make(map[string]string, len(names))
	for _, name := range names {
		match := migrationFilePattern.FindStringSubmatch(name)
		if match == nil {
			t.Errorf("migration filename %q must match NNNNN_snake_case.sql", name)
			continue
		}
		version := match[1]
		if prev, dup := seen[version]; dup {
			t.Errorf("duplicate migration version %s: %s and %s", version, prev, name)
		}
		seen[version] = name

		raw, err := Files.ReadFile(name)
		if err != nil {
			t.Errorf("read %s: %v", name, err)
			continue
		}
		content := string(raw)
		upIdx := strings.Index(content, "-- +goose Up")
		downIdx := strings.Index(content, "-- +goose Down")
		if upIdx < 0 {
			t.Errorf("%s missing '-- +goose Up' directive", name)
		}
		if downIdx < 0 {
			t.Errorf("%s missing '-- +goose Down' directive", name)
		}
		if upIdx >= 0 && downIdx >= 0 {
			if downIdx < upIdx {
				t.Errorf("%s has '-- +goose Down' before '-- +goose Up'", name)
			}
			upBody := strings.TrimSpace(content[upIdx+len("-- +goose Up") : downIdx])
			if upBody == "" {
				t.Errorf("%s has empty '-- +goose Up' section", name)
			}
		}
	}
}
