# Disaster prep supplies

Offline-first phone page for tracking disaster-preparedness supplies (barcode, quantity, and best-before / used-by dates). Data stays in the browser’s `localStorage`. This repository is a plain static site: no framework, no install, and no build step.

## Deploy on Vercel

Import the repository and use:

- Framework preset: **Other**
- Build command: leave empty
- Output directory: repository root (`.` )
- Install command: leave empty

No environment variables or secrets are required. `vercel.json` only sets headers so `sw.js` is served as JavaScript with `Cache-Control: no-cache` (service workers must not be cached long-term) and so `manifest.webmanifest` is served as a web app manifest.
