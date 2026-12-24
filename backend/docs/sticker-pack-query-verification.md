# Sticker pack query verification

Measurements recorded on 2026-10-26 for the
[sticker pack discovery and visibility contract](stickers.md).

## Method and dataset

The queries were measured with `EXPLAIN (ANALYZE, BUFFERS)` on local Docker
PostgreSQL 18.3 in an isolated test database. Session-local temporary tables
provided the synthetic data; writes ran inside transactions ending in
`ROLLBACK`.

The ranking dataset contained 5,000 nonempty packs and 100,000 subscriptions
distributed across approximately 20,000 user IDs, with 20 subscriptions per
pack. Of these packs, 4,550 were public and 50 public packs matched the
single-character Chinese query `猫`. Visibility used a text column to simulate
the enum. The fixture retained relevant keys and indexes but did not reproduce
the complete production schema or data distribution. These measurements compare
query paths; they do not predict production response times.

Ranking selected 21 rows with a reference time of `2026-10-26T00:00:00Z` and
a 30-day recent window. The baseline subscription indexes were the
`(uid, pack_id)` primary key and `(uid, subscribed_at DESC)`. The same queries
were measured after adding `(pack_id, subscribed_at)` and running `ANALYZE`.

## Ranking and search

The aggregate query is `DISCOVERY_SQL` in
[sticker_discovery.rs](../src/services/sticker_discovery.rs).

| Query | Without pack index | With pack index | Execution path |
| --- | --- | --- | --- |
| Trending without a keyword | 57.3 ms | 58.9 ms | Scans 100,000 subscriptions, hash join and aggregate, top-N sort |
| Single-character Chinese search | 16.9 ms | 7.3 ms | The pack index restricts subscription reads to 50 matching packs and 1,000 records |

Both queries scan pack metadata to evaluate visibility and substring matching.
The unfiltered ranking still aggregates qualifying subscriptions; the new index
does not remove that work. The index also supports reading and removing
subscriptions when a pack becomes private.

The implementation includes `(pack_id, subscribed_at)` and retains the existing
user-oriented indexes. It uses live database statistics without a ranking cache
or search engine. Cache decisions should be revisited if measured request volume
and aggregation cost warrant them. No trigram index was evaluated for these
short Chinese substring queries.

## Bounded previews

`load_preview_stickers` in the discovery service uses a lateral lookup with
`LIMIT 4` per pack, followed by a batch load of stickers and media. Selecting IDs
for 20 packs took approximately 0.18 ms using the existing
`(pack_id, added_at, sticker_id)` index and one bounded index-only scan per pack.
This performance fixture contained only one sticker per pack. Separate database
tests cover packs with more than four stickers, equal addition times, shared
stickers, and empty packs.

A separate comparison used 1,000 packs with 200 stickers each and a page of
20 packs. Selecting a first preview with a joined `DISTINCT ON` query scanned
200,000 stickers and performed 4,000 media lookups, taking approximately
31.9 ms. Bounding each pack to four stickers before joining read 80 stickers
and their media, taking approximately 0.78 ms. These are individual SQL timings,
not complete endpoint timings.

Discovery reuses the first of its four previews for `previewSticker`, so summary
assembly does not run the separate first-preview query. When repeating these
measurements, regenerate the synthetic data, run `ANALYZE`, and record the
PostgreSQL version, dataset sizes, index definitions, and execution plans.

## Individual sticker search

[Sticker search](../src/features/stickers/search.rs) uses a multicolumn GIN
expression index on the characters of lowercased names and emoji captions.
This supports single-character input. The query checks the contiguous name
substring separately. For emoji, it selects distinct captions containing a
candidate initial character, checks complete graphemes in Rust, then uses a
partial B-tree index on non-null captions for exact lookup. Filtering and
ranking use existing per-user favorite and subscription keys.

On local PostgreSQL 18.7, a temporary fixture used 100,000 stickers distributed
across 5,000 packs (10% private), 100,000 favorites and 100,000 subscriptions.
The table below gives median SQL execution times from five
`EXPLAIN (ANALYZE, BUFFERS)` runs with custom plans, offset zero and a
41-row limit. All four ranking plans used bitmap index scans on stickers
and a top-N sort. The two search indexes occupied 976 KiB and 744 KiB in
this fixture.

| Search input | Caption candidates | Ranking |
| --- | ---: | ---: |
| 猫, name only, 1,000 matching names | — | 2.75 ms |
| 快乐, name only, 19,000 matching names | — | 23.84 ms |
| 哭, expanded to 😭 and 😢 | 1.15 ms | 5.01 ms |
| 😂, direct emoji | 1.84 ms | 6.42 ms |

These figures exclude planning, grapheme checks, media loading, transport
and concurrent load. Common terms can still require ranking many matches.

## Search shortcut aggregation

A local PostgreSQL run on 2026-12-24 used transaction-local copies of the
sticker and pack tables with their indexes, 100,000 stickers and 1,000 packs.
After `ANALYZE`, the grouped caption query used sequential scans, a hash join
and a hash aggregate. It reduced 66,600 matching stickers to 3,150 caption
groups in 24.2 ms. This measures SQL execution only. The job needs all public
captions and runs once per refresh, independently of the number of readers.
