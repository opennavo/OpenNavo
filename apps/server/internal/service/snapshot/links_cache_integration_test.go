//go:build integration

package snapshot

import (
	"context"
	"fmt"
	"sync/atomic"
	"testing"
	"time"

	"github.com/opennavo/opennavo/server/internal/cache"
	"github.com/opennavo/opennavo/server/internal/domain"
	"github.com/opennavo/opennavo/server/internal/testutil"
	"github.com/stretchr/testify/require"
)

type countingBackend struct {
	cache.Backend
	saves atomic.Int64
}

func (c *countingBackend) Save(ctx context.Context, key string, data []byte, ttl time.Duration) error {
	c.saves.Add(1)
	return c.Backend.Save(ctx, key, data, ttl)
}

func TestLinkCatalogCacheIgnoresUnrelatedCaskEditsAndFencesWithdrawals(t *testing.T) {
	ctx := context.Background()
	st := testutil.NewSEOStore(t)

	require.NoError(t, st.DB.Exec(`INSERT INTO packages(id,kind,token,full_token,tap,name,version,version_base,source_locale,raw,raw_hash)
 VALUES(801,'cask','unrelated-cask','unrelated-cask','homebrew/cask','Unrelated Cask','1.0','1.0','en-US','{}','fixture')`).Error)

	verStr := "1.0.0"
	homepage := "https://example.com"
	downloadURL := "https://example.com/app.dmg"
	linkID, err := st.WriteLinkApp(ctx, 0, domain.LinkInput{
		Token:        "demo-link",
		Name:         "Demo Link",
		SourceLocale: "en-US",
		Homepage:     &homepage,
		DownloadURL:  &downloadURL,
		Pricing:      "free",
		BundleIDs:    []string{"com.example.demo"},
		Version:      &verStr,
	})
	require.NoError(t, err)

	counted := &countingBackend{Backend: cache.Redis{Client: st.Redis}}
	svc := &Service{
		Store: st,
		Cache: cache.Visibility{Backend: counted, Generation: st.VisibilityGeneration},
	}

	initialGen, err := st.LinkCatalogGeneration(ctx)
	require.NoError(t, err)

	first, etag1, notModified, err := svc.LinksIfModified(ctx, nil)
	require.NoError(t, err)
	require.False(t, notModified)
	require.Len(t, first.Items, 1)
	require.Equal(t, int64(1), counted.saves.Load())

	// Three consecutive edits to an unrelated cask (packages, package_i18n, package_meta, catalog_changes,
	// content_revisions, and c:home:* invalidation) must not advance link_generation or rebuild link cache.
	for i := 1; i <= 3; i++ {
		summary := fmt.Sprintf("Unrelated summary %d", i)
		require.NoError(t, st.DB.Exec(`UPDATE packages SET desc_en=?,updated_at=now() WHERE id=801`, summary).Error)
		require.NoError(t, st.DB.Exec(`INSERT INTO package_i18n(package_id,locale,source_locale,source,status,summary,description)
 VALUES(801,'en-US','en-US','human','source',?,'desc')
 ON CONFLICT(package_id,locale) DO UPDATE SET summary=EXCLUDED.summary,updated_at=now()`, summary).Error)
		require.NoError(t, st.DB.Exec(`INSERT INTO package_meta(package_id,hidden,visibility_reason)
 VALUES(801,?,'test reason')
 ON CONFLICT(package_id) DO UPDATE SET hidden=EXCLUDED.hidden,updated_at=now()`, i%2 == 1).Error)
		require.NoError(t, st.DB.Exec(`INSERT INTO catalog_changes(package_id,kind,token,op,reason) VALUES(801,'cask','unrelated-cask','upsert','content')`).Error)
		reqID := fmt.Sprintf("req-%d", i)
		require.NoError(t, st.DB.Exec(`INSERT INTO content_revision_requests(request_id) VALUES(?) ON CONFLICT DO NOTHING`, reqID).Error)
		require.NoError(t, st.DB.Exec(`INSERT INTO content_revisions(entity,object_key,version,action,operation_id,required_permissions,actor_type,request_id,before_data,after_data)
 VALUES('package','801',?,'update','updatePackage',ARRAY['catalog:package:edit'],'admin',?,'{}','{}')`, i, reqID).Error)
		require.NoError(t, cache.Invalidate(ctx, st.Redis, []string{"c:home:*"}))

		genNow, genErr := st.LinkCatalogGeneration(ctx)
		require.NoError(t, genErr)
		require.Equal(t, initialGen, genNow)

		_, gotETag, hit304, pollErr := svc.LinksIfModified(ctx, &etag1)
		require.NoError(t, pollErr)
		require.True(t, hit304)
		require.Equal(t, etag1, gotETag)

		full, fullErr := svc.Links(ctx)
		require.NoError(t, fullErr)
		require.Equal(t, etag1, full.ETag)
		require.Equal(t, int64(1), counted.saves.Load(), "unrelated cask change %d must not rebuild link cache", i)
	}

	// Updating the link's own summary advances link_generation and serves fresh 200.
	require.NoError(t, st.DB.Exec(`INSERT INTO package_i18n(package_id,locale,source_locale,source,status,summary)
 VALUES(?,'en-US','en-US','human','source','Updated link summary')`, linkID).Error)
	updated, etag2, notModified, err := svc.LinksIfModified(ctx, &etag1)
	require.NoError(t, err)
	require.False(t, notModified)
	require.NotEqual(t, etag1, etag2)
	require.Equal(t, "Updated link summary", *updated.Items[0].Summary.EnUS)

	// Withdrawing the link advances link_generation so old ETag never returns 304.
	require.NoError(t, st.RemoveLinkApp(ctx, linkID))
	afterWithdraw, etag3, notModified, err := svc.LinksIfModified(ctx, &etag2)
	require.NoError(t, err)
	require.False(t, notModified)
	require.NotEqual(t, etag2, etag3)
	require.Empty(t, afterWithdraw.Items)
}
