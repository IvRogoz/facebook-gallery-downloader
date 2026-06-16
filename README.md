# Facebook Gallery Downloader

Downloads photos accessible through your current logged-in Facebook session.

Version 3.1 opens each discovered photo in a hidden logged-in Facebook tab,
inspects the displayed image dimensions, downloads the largest displayed image,
and closes the resolver tab. Grid thumbnails are ignored.

## Install

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked**.
4. Select this `facebook-gallery-downloader` folder.

## Use

1. Log in to Facebook.
2. Open the target profile/page Photos tab or a specific album.
3. Click the extension icon.
4. Click **Scan and download**.
5. Keep the Facebook tab open until the extension reports completion.

Chrome saves images under `Downloads/Facebook-Gallery/<gallery-name>/`.

For large galleries, select the slow delay to reduce Facebook rate limiting.

The **Stop** button stops gallery scanning and photo resolution, prevents new
downloads, and cancels downloads still active in Chrome.

## Debugging

The popup keeps a persistent debug log containing:

- Every gallery scan pass and discovered photo-link count
- Facebook photo-page HTTP status and redirects
- Every extracted full-size CDN image URL
- Chrome download IDs, final states, and interruption reasons

After a failed run, open **Debug log** and click **Copy debug** or
**Save debug JSON**.
