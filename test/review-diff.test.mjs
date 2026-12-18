import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseReviewDiff } from '../client/review-diff.js'

test('Review shows only actual code changes, numbering both sides independently across hunks', () => {
  const [file] = parseReviewDiff(` src/movie list.js | 5 +++--
 1 file changed, 3 insertions(+), 2 deletions(-)

diff --git a/src/movie list.js b/src/movie list.js
index aabbed7..fcae27b 100644
--- a/src/movie list.js\t
+++ b/src/movie list.js\t
@@ -2,3 +2,4 @@ function search()
   before
--- old
+++ new
+
   after
@@ -19 +20 @@
-[REDACTED]
\\ No newline at end of file
+<span>literal</span>
`.replaceAll('\n', '\r\n'))
  assert.equal(file.path, 'src/movie list.js')
  assert.equal(file.status, 'modified')
  assert.equal(file.additions, 3)
  assert.equal(file.deletions, 2)
  assert.deepEqual(file.rows, [
    { type: 'hunk', text: '@@ -2,3 +2,4 @@ function search()' },
    { type: 'context', old: 2, new: 2, text: '  before' },
    { type: 'del', old: 3, text: '-- old' },
    { type: 'add', new: 3, text: '++ new' },
    { type: 'add', new: 4, text: '' },
    { type: 'context', old: 4, new: 5, text: '  after' },
    { type: 'hunk', text: '@@ -19 +20 @@' },
    { type: 'del', old: 19, text: '[REDACTED]' },
    { type: 'meta', text: '\\ No newline at end of file' },
    { type: 'add', new: 20, text: '<span>literal</span>' },
  ])
})

test('Review separates additions, deletions, mode changes, renames and binary or untracked paths', () => {
  const files = parseReviewDiff(String.raw`diff --git "a/\347\211\207\345\215\225.js" "b/\347\211\207\345\215\225.js"
new file mode 100644
--- /dev/null
+++ "b/\347\211\207\345\215\225.js"
@@ -0,0 +1 @@
+added
diff --git a/a/old.js b/a/old.js
deleted file mode 100644
--- a/a/old.js
+++ /dev/null
@@ -1 +0,0 @@
-removed
diff --git a/a/name b/b/new name
similarity index 100%
rename from a/name
rename to b/new name
diff --git a/image.png b/image.png
index 92a0a1d..a009798 100644
Binary files a/image.png and b/image.png differ
diff --git a/launch b/launch
old mode 100644
new mode 100755

? local notes.txt
? "b/\347\211\207\".txt"`)
  assert.deepEqual(files.map(f => [f.status, f.path, f.additions, f.deletions]), [
    ['added', '片单.js', 1, 0],
    ['deleted', 'a/old.js', 0, 1],
    ['renamed', 'b/new name', 0, 0],
    ['binary', 'image.png', 0, 0],
    ['modified', 'launch', 0, 0],
    ['untracked', 'local notes.txt', 0, 0],
    ['untracked', 'b/片".txt', 0, 0],
  ])
  assert.equal(files[2].oldPath, 'a/name')
  assert.equal(files[3].rows[0].type, 'meta')
  assert.equal(files[4].rows[1].text, 'new mode 100755')
  assert.equal(files[5].rows.length, 0)
})

test('Unrecognized or missing patch headers use raw fallback and a cut-off hunk counts only visible changes', () => {
  for (const text of ['', 'unexpected data', 'diff --git a/partial', '@@ -1 +1 @@\n+part\ndiff --git a/y b/y'])
    assert.deepEqual(parseReviewDiff(text), [])
  const [file] = parseReviewDiff('diff --git a/x b/x\n@@ -1 +1,200 @@\n+partial')
  assert.equal(file.additions, 1)
  assert.equal(file.rows.at(-1).text, 'partial')
  assert.equal(parseReviewDiff('? new folder/')[0].path, 'new folder/')
})
