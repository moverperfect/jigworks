# The code editor is CodeMirror

The Workspace page's code editor is CodeMirror 6, not Monaco. The page has to work on a phone, and most Developers don't write code (ADR 0018), so the editor mustn't slow it. When we chose, on 2026-10-12, CodeMirror with TypeScript's grammar was about 155 KB compressed, and Monaco's core about 750 KB, with another 1.5 MB for its TypeScript worker. Monaco doesn't support mobile browsers; CodeMirror uses the phone's own selection and editing.

What Monaco has over CodeMirror is TypeScript checking in the browser. The platform doesn't want that: a Check runs ts-rust in a Dynamic Worker (ADR 0010), with the Workspace's own Packages, and the page shows its problems in the editor. A second checker in the browser would be another TypeScript, giving other answers.

## Consequences

- The editor completes keywords and the file's own words, but knows no types. Type hints would have to come from the platform.
- Problems show after a Check, not at each keystroke.
