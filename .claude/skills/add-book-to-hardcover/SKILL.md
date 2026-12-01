---
name: add-book-to-hardcover
description: Add a book to the Hardcover catalog and/or the library-hold queue. Use when a book can't be found on Hardcover, when `hardcover add` reports "no confident match", or when asked to curate books from a review/article into the reading queue. Covers metadata sourcing, duplicate checking, and the undocumented insert_book mutation.
---

# Adding books to Hardcover

Two different jobs, often confused. Establish which one you're doing first.

| Situation | Do this |
|---|---|
| Book exists on Hardcover | `library-hold hardcover add "<title>" --author <name>` |
| Book is **not** on Hardcover | `library-hold hardcover new-book …` (below), then add to the list |
| Work exists, this edition doesn't | **Neither.** Add an edition to the existing book — see Duplicates |
| You want it borrowed soon | Place the hold directly — see Getting it actually borrowed |

## Step 1 — Confirm it's really missing

Title search is unreliable; **ISBN is the definitive check**. `hardcover add`
returning "no confident match" is suggestive, not proof — it may be a phrasing
mismatch, or the search index may simply be stale.

```bash
library-hold hardcover add "<title>" --author "<surname>"   # candidates, or a match
```

`new-book` re-checks the ISBN itself and refuses on a hit, so you cannot create
a duplicate by accident — but check first anyway so you don't waste effort
assembling metadata for a book that's already there.

## Step 2 — Gather metadata from an authoritative source

Hardcover's sourcing hierarchy, best first:

1. Book jacket / publisher's own page
2. Author or publisher website
3. Library of Congress / WorldCat
4. Booksellers (Barnes & Noble, Amazon)
5. Other data sources (Open Library, Google Books)

For a US trade book, the distributor's page (often PenguinRandomHouse) is
usually the most complete single source: page count, release date, imprint,
format, ISBN, age range.

Collect: **title, author, ISBN-13, page count, release date, publisher imprint,
format**. Also collect the **original-language ISBN** for a translation — you
need it for the duplicate check in step 3.

Watch out for:
- **Imprint vs publisher.** "NYRB Kids" and "New York Review Books" are separate
  rows on Hardcover. Use the imprint printed on the book.
- **Title conventions.** Use the official English title. For a translation, the
  official translated title — never an unofficial rendering.

## Step 3 — Dry run

```bash
library-hold hardcover new-book "Ahab and the White Whale" \
  --author "Manuel Marsol" \
  --translator "Chloe Garcia Roberts" \
  --isbn 9798896230052 \
  --also-isbn 9788426394613 \
  --pages 40 --released 2026-05-26 \
  --publisher "NYRB Kids" --format Hardcover \
  --dry-run
```

`--dry-run` resolves every id, runs the full duplicate check, prints the exact
payload, and writes nothing. **Always dry-run first.**

Name lookups are **exact** — the server rejects fuzzy matching. On a miss, check
spelling and imprint, or pass `--author-id` / `--publisher-id`. Find an id from
an existing work by that author, or from the Hardcover URL.

`new-book` deliberately **will not create authors or publishers.** If the author
genuinely isn't on Hardcover, that's a bigger contribution than this command
covers — use [hardcover.app/books/new](https://hardcover.app/books/new).

## Step 4 — Create, then add to the queue

Drop `--dry-run` and add `--add-to-list` to put it in the active queue in one go.
The command reads the record back after writing and prints what actually landed —
don't treat the mutation response as proof.

## Duplicates — the one thing to get right

Adding is open to all users and **results are immediately public**. The web form
runs a dedupe search before letting you create anything; **the API does not**.
`new-book` compensates by refusing on any ISBN hit and on a title clash within
the author's bibliography, but it can only check what you give it.

So: pass `--also-isbn` for every other ISBN the work might carry — original
language edition, prior printings. If any ISBN hits, the work already exists and
the right action is to add an *edition* to that book (`insert_edition`), not
create a new book. Duplicates are common and messy to clean up.

## Getting it actually borrowed

Adding to the queue does **not** get a book reserved. Hardcover stores
`list_books.position` but ignores it when ordering, so a new entry reads back
last behind hundreds of books, and topup only ever works the front of the queue.

To borrow it now:

```bash
library-hold go "<title>"        # search the catalog and place the hold
library-hold holds               # check headroom first — the cap is 15 per patron
```

Topup sees holds across every household card, so a manual hold won't be
double-requested.

## Gotchas

- **Search indexing lags ~a day.** A freshly created book won't be findable by
  `hardcover add`. Attach it to a list by `book_id` instead (`--add-to-list`
  does this).
- **The API docs are stale.** They document `createBook(input:)`, which does not
  exist. The live mutation is `insert_book(edition: {dto: BookDtoInput})`, and it
  returns an *edition* id plus `book_id`.
- **No description field** in `BookDtoInput`. Jacket copy has to be added
  separately, via the web UI.
- **`_ilike` is blocked server-wide** (HTTP 403). All name lookups are `_eq`.
- **Set literary type and book category** afterwards in the web UI — the docs ask
  for it and the API path doesn't cover them. Picture books are category "Book";
  "Graphic Novel" is for comics and manga.
