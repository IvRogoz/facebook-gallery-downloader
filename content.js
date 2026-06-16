let scanning = false;
let resolving = false;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalizePhotoUrl(value) {
  try {
    const url = new URL(value, location.href);
    if (url.hostname !== "www.facebook.com") return null;
    const fbid = url.searchParams.get("fbid");
    if (!fbid) return null;
    return `https://www.facebook.com/photo/?fbid=${fbid}`;
  } catch {
    return null;
  }
}

function collectPhotoLinks() {
  const links = new Set();
  for (const anchor of document.querySelectorAll("a[href]")) {
    const link = normalizePhotoUrl(anchor.href);
    if (link) links.add(link);
  }
  return links;
}

function collectRenderedImages() {
  const images = new Set();
  for (const anchor of document.querySelectorAll("a[href]")) {
    if (!normalizePhotoUrl(anchor.href)) continue;
    for (const image of anchor.querySelectorAll("img")) {
      const values = [
        image.currentSrc,
        image.src,
        ...(image.srcset || "").split(",").map((part) => part.trim().split(/\s+/)[0])
      ];
      for (const value of values) {
        const normalized = normalizeMediaUrl(value);
        if (normalized) images.add(normalized);
      }
    }
  }
  return images;
}

function displayedFullSizeImage() {
  const candidates = [];
  for (const image of document.querySelectorAll("img")) {
    const url = normalizeMediaUrl(image.currentSrc || image.src);
    if (!url) continue;
    const width = image.naturalWidth || 0;
    const height = image.naturalHeight || 0;
    const area = width * height;
    if (area < 100_000) continue;
    candidates.push({ url, width, height, area });
  }
  candidates.sort((a, b) => b.area - a.area);
  return candidates[0] || null;
}

function pageName() {
  const heading = document.querySelector("h1");
  return (heading?.textContent || document.title || "Facebook-Gallery")
    .replace(/\s*\|\s*Facebook\s*$/i, "")
    .trim();
}

function decodeFacebookText(text) {
  return text
    .replace(/\\u([0-9a-fA-F]{4})/g, (_match, hex) => {
      return String.fromCharCode(Number.parseInt(hex, 16));
    })
    .replaceAll("\\\\/", "/")
    .replaceAll("\\/", "/")
    .replaceAll("&amp;", "&")
    .replaceAll("https:://", "https://");
}

function normalizeMediaUrl(rawUrl) {
  try {
    const url = new URL(rawUrl.replace(/[),}\]]+$/g, ""));
    if (!url.hostname.startsWith("scontent")) return null;
    if (!url.hostname.endsWith("fbcdn.net")) return null;
    if (!/\.(?:jpe?g|png|webp)$/i.test(url.pathname)) return null;
    if (url.pathname.includes("/t39.30808-1/")) return null;
    return url.href;
  } catch {
    return null;
  }
}

function imageScore(url) {
  const sizes = [...url.matchAll(/(?:s|p|mx)(\d+)x(\d+)/g)];
  let score = sizes.reduce((best, match) => {
    return Math.max(best, Number(match[1]) * Number(match[2]));
  }, 0);
  if (/\/v\/t(?:39\.30808|51\.82787)-/i.test(url)) score += 1_000_000_000;
  if (/[?&](?:stp|cstp|ctp)=/i.test(url)) score += 100_000_000;
  return score;
}

function extractPhotoImage(html, photoId) {
  const decoded = decodeFacebookText(html);
  const regions = [];
  let cursor = 0;

  while ((cursor = decoded.indexOf(photoId, cursor)) !== -1) {
    regions.push(decoded.slice(Math.max(0, cursor - 25_000), cursor + 100_000));
    cursor += photoId.length;
    if (regions.length >= 20) break;
  }

  const source = regions.length ? regions.join("\n") : decoded;
  const raw = source.match(/https:\/\/[^"'\\\s]*fbcdn\.net\/[^"'\\\s]+/g) || [];
  const candidates = [...new Set(raw.map(normalizeMediaUrl).filter(Boolean))];
  candidates.sort((a, b) => imageScore(b) - imageScore(a));
  return {
    image: candidates[0] || null,
    candidates: candidates.length,
    occurrences: regions.length,
    sample: candidates.slice(0, 3)
  };
}

async function publish(state) {
  await chrome.storage.local.set({ state });
  return state;
}

async function log(event, message, details = null, level = "info") {
  await chrome.runtime.sendMessage({
    type: "DEBUG_LOG",
    entry: { event, message, details, level }
  }).catch(() => {});
}

async function resolvePhotoLinks(links, renderedImages, folder, galleryName) {
  resolving = true;
  const images = new Set(renderedImages);
  let failed = 0;

  await log("resolve.start", "Resolving photo pages from authenticated Facebook tab.", {
    links: links.length,
    renderedImages: images.size,
    pageOrigin: location.origin
  });

  for (let index = 0; resolving && index < links.length; index += 1) {
    const link = links[index];
    const photoId = new URL(link).searchParams.get("fbid");
    try {
      const response = await fetch(link, {
        credentials: "include",
        redirect: "follow"
      });
      const html = await response.text();
      const result = extractPhotoImage(html, photoId);
      if (result.image) images.add(result.image);
      else failed += 1;

      await log(
        result.image ? "resolve.auth_image_found" : "resolve.auth_image_missing",
        result.image ? "Resolved image in authenticated tab." : "No media image found in authenticated response.",
        {
          link,
          photoId,
          status: response.status,
          finalUrl: response.url,
          htmlLength: html.length,
          candidates: result.candidates,
          occurrences: result.occurrences,
          sample: result.sample,
          image: result.image
        },
        result.image ? "info" : "error"
      );
    } catch (error) {
      failed += 1;
      await log("resolve.auth_exception", error.message, {
        link,
        stack: error.stack
      }, "error");
    }

    await publish({
      phase: "resolving",
      message: "Resolving images using logged-in Facebook tab...",
      photoLinks: links.length,
      resolved: index + 1,
      images: images.size,
      downloaded: 0,
      failed
    });
    await sleep(100);
  }

  if (!resolving) {
    await log("resolve.stop", "Authenticated resolution stopped.", {
      images: images.size,
      failed
    }, "warn");
    return publish({
      phase: "stopped",
      message: "Stopped by user.",
      photoLinks: links.length,
      images: images.size,
      failed
    });
  }

  resolving = false;
  await log("resolve.auth_complete", "Authenticated resolution complete.", {
    links: links.length,
    images: images.size,
    failed
  });
  chrome.runtime.sendMessage({
    type: "DOWNLOAD_IMAGES",
    folder,
    galleryName,
    images: [...images],
    photoLinks: links.length,
    failed
  }).catch(async (error) => {
    await log("download.dispatch_failed", error.message, { stack: error.stack }, "error");
  });
}

async function scan(folder, delay) {
  scanning = true;
  const links = new Set();
  const renderedImages = new Set();
  let unchanged = 0;
  let previousHeight = 0;
  await log("scan.start", "Started gallery scan.", {
    pageUrl: location.href,
    title: document.title,
    folder,
    delay
  });

  while (scanning && unchanged < 8) {
    for (const link of collectPhotoLinks()) links.add(link);
    for (const image of collectRenderedImages()) renderedImages.add(image);

    const height = Math.max(
      document.body.scrollHeight,
      document.documentElement.scrollHeight
    );

    if (height === previousHeight) unchanged += 1;
    else unchanged = 0;
    previousHeight = height;

    await log("scan.pass", "Completed scroll pass.", {
      links: links.size,
      renderedImages: renderedImages.size,
      height,
      unchanged
    });

    await publish({
      phase: "scanning",
      message: `Scanning gallery... ${unchanged}/8 stable passes`,
      photoLinks: links.size
    });

    window.scrollTo({ top: height, behavior: "smooth" });
    await sleep(delay);
  }

  for (const link of collectPhotoLinks()) links.add(link);
  for (const image of collectRenderedImages()) renderedImages.add(image);

  if (!scanning) {
    await log("scan.stop", "Scan stopped by user.", { links: links.size }, "warn");
    return publish({ phase: "stopped", message: "Stopped.", photoLinks: links.size });
  }

  scanning = false;
  await log("scan.complete", "Gallery scan completed.", {
    links: links.size,
    renderedImages: renderedImages.size,
    galleryName: pageName()
  });
  await log("resolve.tabs_dispatch", "Sending photo links to full-size tab resolver.", {
    photoLinks: links.size,
    thumbnailImagesIgnored: renderedImages.size
  });
  await publish({
    phase: "resolving",
    message: "Gallery scan complete. Opening each photo to resolve full-size images...",
    photoLinks: links.size,
    resolved: 0,
    downloaded: 0,
    failed: 0
  });
  chrome.runtime.sendMessage({
    type: "RESOLVE_PHOTO_TABS",
    folder,
    galleryName: pageName(),
    links: [...links]
  }).catch(async (error) => {
    await log("resolve.tabs_dispatch_failed", error.message, { stack: error.stack }, "error");
    await publish({
      phase: "error",
      message: `Could not start full-size resolver: ${error.message}`,
      photoLinks: links.size
    });
  });
  return {
    phase: "resolving",
    message: "Full-size photo resolver started.",
    photoLinks: links.size
  };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === "PING") {
    sendResponse({ ok: true, pageUrl: location.href });
    return;
  }

  if (message.type === "START_SCAN") {
    if (scanning) {
      sendResponse({ phase: "scanning", message: "A scan is already running." });
      return;
    }
    scan(message.folder, message.delay).then(sendResponse);
    return true;
  }

  if (message.type === "STOP_SCAN") {
    scanning = false;
    resolving = false;
    sendResponse({ phase: "stopping", message: "Stopping scan..." });
  }

  if (message.type === "GET_FULL_SIZE_IMAGE") {
    const image = displayedFullSizeImage();
    sendResponse({
      image,
      pageUrl: location.href,
      title: document.title,
      readyState: document.readyState
    });
  }
});
