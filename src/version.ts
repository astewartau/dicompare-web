// dicompare-web version (keep in sync with package.json and git tags)
// Updated automatically by the version-bump GitHub Action on release
export const VERSION = '0.15.8';

// dicompare pip package version. Set by hand when moving to a new dicompare
// release (then run sync:registry and sync:metaschema, and rebuild
// src/wasm/dicompare from that release with scripts/build-wasm.sh). The app
// installs this version from PyPI in Pyodide for protocol files; the embed
// worker (src/embed) reports it as its dicompare version. Not checked
// against PyPI.
export const DICOMPARE_VERSION = '0.12.0';
