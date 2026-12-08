package cache

import "time"

// PackageDetailPrefix versions the public detail payload and its invalidation patterns.
const PackageDetailPrefix = "c:pkg:c5:"

// PackageDetailTTL also bounds how long a successful provenance refresh may be cached.
const PackageDetailTTL = 10 * time.Minute

// PackageListPrefix versions cached /packages summary list pages.
const PackageListPrefix = "c:pkg:list:c1:"

// PackageListPattern invalidates all cached /packages summary list pages without flushing detail entries.
const PackageListPattern = "c:pkg:list:*"

// ReleaseTimelinePrefix versions compressed release timeline payloads (c5) so rolling deployments
// never collide with plain-JSON entries (c4) or older editorial/notes rules (c3).
const ReleaseTimelinePrefix = "c:rel:c5:"

// PackagePatterns returns targeted invalidation patterns for a single package's
// cached detail, release timeline, dependency and related views across locales.
func PackagePatterns(kind, token string) []string {
	identity := PatternLiteral(kind) + ":" + PatternLiteral(token) + ":*"
	return []string{
		PackageDetailPrefix + identity,
		ReleaseTimelinePrefix + identity,
		"c:dep:*:" + identity,
		"c:related:*:" + identity,
	}
}
