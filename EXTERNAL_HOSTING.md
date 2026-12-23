# External Hosting for Persistent Systems Annual Report 2026 Assets

This environment does not have authenticated Firebase Storage / Google Cloud Storage upload credentials, so the original PDF and flipbook pages cannot be uploaded automatically from here.

## Files Moved Out of the Production Build
- `source-assets/persistent-annual-report-2026_a5da08e7.pdf` (12.15 MB) — preserved untouched as the source document and excluded from `public/`, `dist/`, `.dockerignore`, and `.gcloudignore`.
- `public/ar2026/*.webp` (2.05 MB total, optimized from 4.52 MB) — loaded on demand only when the user opens the Persistent Systems project, with proximity lazy loading for only the current and nearby spreads.

## Uploading to Firebase Storage / Google Cloud Storage
Target bucket configured in `firebase-applet-config.json`:
`khaki-xanthometer-qct7q.firebasestorage.app`

```bash
# Option A: Google Cloud Storage (public read CDN folder)
gsutil -m cp -r source-assets/persistent-annual-report-2026_a5da08e7.pdf gs://khaki-xanthometer-qct7q.firebasestorage.app/ar2026/
gsutil -m cp -r public/ar2026/*.webp gs://khaki-xanthometer-qct7q.firebasestorage.app/ar2026/
```

Once uploaded to a public GCS/CDN folder, set the base URL before the flipbook script in `index.html`:

```html
<script>
  window.AR_FLIPBOOK_BASE_URL = "https://storage.googleapis.com/khaki-xanthometer-qct7q.firebasestorage.app/ar2026/";
</script>
```

After verifying the external URLs return HTTP 200, you can also remove `public/ar2026/*.webp` (keeping `cover-thumb.webp` local if desired for instant Work-card paint) to shrink `dist/` by another ~2 MB.
