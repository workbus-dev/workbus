// What the bus gives worker:workbus-app (design/workbus.md §5.1): the most any seat may have, as
// one grant an owner makes (scripts/org-setup.ts). Each seat is narrowed to its doc's can, which
// the reconciler checks is within this, and so is each app (apps/manifest.ts). The app itself also edits org/, to seed it; seats only
// post there.
export const APP_CAN = {
  'org/': ['read', 'post', 'react', 'label', 'edit'],
  'eng/': ['read', 'post', 'react', 'label', 'edit'],
  'ops/': ['read', 'post', 'react', 'label', 'edit'],
  'dm/': ['read', 'post', 'react', 'label', 'edit'],
  // Plans the advisor writes (docs/plans/), and in time other seats' docs.
  'docs/': ['read', 'post', 'react', 'label', 'edit'],
  // Apps' spec docs (design/workbus.md §7.1): the app reads each manifest and replies in its thread
  // when one can't apply; the builder (phase 4, step 5) will write them. Apps themselves are given
  // nothing here (apps/manifest.ts).
  'apps/': ['read', 'post', 'react', 'label', 'edit'],
}
