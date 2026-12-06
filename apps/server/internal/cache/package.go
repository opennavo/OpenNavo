package cache

import "time"

// PackageDetailPrefix versions the public detail payload and its invalidation patterns.
const PackageDetailPrefix = "c:pkg:c5:"

// PackageDetailTTL also bounds how long a successful provenance refresh may be cached.
const PackageDetailTTL = 10 * time.Minute

// ReleaseTimelinePrefix versions compressed release timeline payloads (c5) so rolling deployments
// never collide with plain-JSON entries (c4) or older editorial/notes rules (c3).
const ReleaseTimelinePrefix = "c:rel:c5:"
