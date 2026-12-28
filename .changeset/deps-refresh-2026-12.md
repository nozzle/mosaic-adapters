---
'@nozzleio/mosaic-core': patch
'@nozzleio/mosaic-tanstack-table-core': patch
'@nozzleio/mosaic-tanstack-react-table': patch
'@nozzleio/react-mosaic': patch
---

Update the TanStack Store runtime dependencies to the versions TanStack Table 9.3.8 uses: `@tanstack/store` `^0.11.3` in `@nozzleio/mosaic-core` and `@tanstack/react-store` `^0.11.4` in `@nozzleio/react-mosaic`.

Packages are now built with TypeScript 7.1 and tsdown 0.23.11. Declaration files no longer reference source maps that were never published. Public APIs and peer dependency ranges are unchanged.
