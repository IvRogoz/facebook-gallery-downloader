const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MAX_LOG_ENTRIES = 1000;
let stopRequested = false;
const activeDownloadIds = new Set();
let resolverTabId = null;

class StopRequestedError extends Error {
  constructor() {
    super("Stopped by user.");
    this.name = "StopRequestedError";
  }
}

function throwIfStopped() {
  if (stopRequested) throw new StopRequestedError();
}

function errorDetails(error) {
  return {
    name: error?.name || "Error",
    message: error?.message || String(error),
    stack: error?.stack || null,
    lastError: chrome.runtime.lastError?.message || null
  };
}

async function debugLog(event, message, details = null, level = "info") {
  const { debugLog = [] } = await chrome.storage.local.get("debugLog");
  debugLog.push({
    time: new Date().toISOString(),
    level,
    event,
    message,
    details
  });
  await chrome.storage.local.set({
    debugLog: debugLog.slice(-MAX_LOG_ENTRIES)
  });
}

function safeName(value) {
  return (value || "Facebook-Gallery")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/[. ]+$/g, "")
    .slice(0, 100) || "Facebook-Gallery";
}

function decodeFacebookText(text) {
  return text
    .replace(/\\u([0-9a-fA-F]{4})/g, (_match, hex) => {
      return String.fromCharCode(Number.parseInt(hex, 16));
    })
    .replaceAll("\\\\/", "/")
    .replaceAll("\\/", "/")
    .replaceAll("\\\\", "\\")
    .replaceAll("&amp;", "&")
    .replaceAll("https:://", "https://")
    .replaceAll("http:://", "http://");
}

function imageScore(url) {
  const sizes = [...url.matchAll(/(?:s|p|mx)(\d+)x(\d+)/g)];
  let score = sizes.reduce((best, match) => {
    return Math.max(best, Number(match[1]) * Number(match[2]));
  }, 0);
  if (/\/v\/t(?:39\.30808|51\.82787|51\.2885)-/i.test(url)) score += 1_000_000_000;
  if (/[?&](?:stp|cstp|ctp)=/i.test(url)) score += 100_000_000;
  return score;
}

function normalizeCdnUrl(rawUrl) {
  let value = rawUrl
    .replaceAll("&quot;", "")
    .replaceAll("&#34;", "")
    .replace(/[),}\]]+$/g, "");

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const decoded = decodeURIComponent(value);
      if (decoded === value) break;
      value = decoded;
    } catch {
      break;
    }
  }

  try {
    const url = new URL(value);
    if (!url.hostname.endsWith("fbcdn.net")) return null;
    if (!url.hostname.startsWith("scontent")) return null;
    if (!/\.(?:jpe?g|png|webp)$/i.test(url.pathname)) return null;
    if (url.pathname.includes("/t39.30808-1/")) return null;
    if (url.pathname.includes("/hads-")) return null;
    return url.href;
  } catch {
    return null;
  }
}

function findMediaCandidates(text) {
  const matches = text.match(/https:\/\/[^"'\\\s]*fbcdn\.net\/[^"'\\\s]+/g) || [];
  const normalized = matches.map(normalizeCdnUrl).filter(Boolean);
  const candidates = [...new Set(normalized)];
  candidates.sort((a, b) => imageScore(b) - imageScore(a));
  return { matches, normalized, candidates };
}

function extractImages(html, photoId) {
  const decoded = decodeFacebookText(html);
  const all = findMediaCandidates(decoded);
  const contextualText = [];
  let cursor = 0;

  while (photoId && (cursor = decoded.indexOf(photoId, cursor)) !== -1) {
    contextualText.push(decoded.slice(Math.max(0, cursor - 20_000), cursor + 80_000));
    cursor += photoId.length;
    if (contextualText.length >= 20) break;
  }

  const contextual = findMediaCandidates(contextualText.join("\n"));
  const candidates = contextual.candidates.length ? contextual.candidates : all.candidates;
  return {
    image: candidates[0] || null,
    decodedLength: decoded.length,
    photoIdOccurrences: contextualText.length,
    usedContextualCandidates: contextual.candidates.length > 0,
    rawMatches: all.matches.length,
    rawSamples: all.matches.slice(0, 5),
    normalizedMatches: all.normalized.length,
    uniqueCandidates: candidates.length,
    sampleCandidates: candidates.slice(0, 3)
  };
}

async function updateState(patch) {
  const { state = {} } = await chrome.storage.local.get("state");
  await chrome.storage.local.set({ state: { ...state, ...patch } });
}

async function fetchPhoto(link) {
  throwIfStopped();
  await debugLog("resolve.fetch_start", "Fetching Facebook photo page.", { link });
  const response = await fetch(link, {
    credentials: "include",
    redirect: "follow"
  });
  const responseInfo = {
    link,
    status: response.status,
    statusText: response.statusText,
    redirected: response.redirected,
    finalUrl: response.url,
    contentType: response.headers.get("content-type")
  };
  if (!response.ok) {
    await debugLog("resolve.fetch_http_error", "Facebook photo page request failed.", responseInfo, "error");
    throw new Error(`Facebook returned ${response.status} ${response.statusText}`);
  }
  const html = await response.text();
  throwIfStopped();
  const photoId = new URL(link).searchParams.get("fbid");
  const extraction = extractImages(html, photoId);
  const image = extraction.image;
  await debugLog(
    image ? "resolve.image_found" : "resolve.image_missing",
    image ? "Resolved image URL." : "No Facebook CDN image URL found in response.",
    {
      ...responseInfo,
      htmlLength: html.length,
      decodedLength: extraction.decodedLength,
      photoId,
      photoIdOccurrences: extraction.photoIdOccurrences,
      usedContextualCandidates: extraction.usedContextualCandidates,
      rawCdnMatches: extraction.rawMatches,
      rawCdnSamples: extraction.rawSamples,
      normalizedImageMatches: extraction.normalizedMatches,
      uniqueImageCandidates: extraction.uniqueCandidates,
      sampleCandidates: extraction.sampleCandidates,
      image
    },
    image ? "info" : "error"
  );
  return image;
}

async function runDownload(message) {
  stopRequested = false;
  const folder = safeName(message.folder);
  const gallery = safeName(message.galleryName);
  const uniqueImages = new Set();
  const imageOwners = new Map();
  let failed = 0;
  await debugLog("run.start", "Started resolve and download job.", {
    folder,
    gallery,
    photoLinks: message.links.length
  });

  for (let index = 0; index < message.links.length; index += 1) {
    throwIfStopped();
    try {
      const image = await fetchPhoto(message.links[index]);
      if (image) {
        uniqueImages.add(image);
        const owners = imageOwners.get(image) || [];
        owners.push(message.links[index]);
        imageOwners.set(image, owners);
        if (owners.length === 2) {
          await debugLog("resolve.duplicate_image", "Same image resolved from multiple photo pages.", {
            image,
            photoPages: owners
          }, "warn");
        }
      }
      else failed += 1;
    } catch (error) {
      if (error instanceof StopRequestedError) throw error;
      failed += 1;
      await debugLog("resolve.exception", "Photo page resolution failed.", {
        link: message.links[index],
        error: errorDetails(error)
      }, "error");
    }

    await updateState({
      phase: "resolving",
      message: "Resolving full-size images...",
      photoLinks: message.links.length,
      resolved: index + 1,
      downloaded: 0,
      failed
    });
    await sleep(150);
    throwIfStopped();
  }

  const images = [...uniqueImages];
  let downloaded = 0;
  await debugLog("resolve.complete", "Finished resolving photo pages.", {
    requested: message.links.length,
    uniqueImages: images.length,
    duplicatedImages: [...imageOwners.values()].filter((owners) => owners.length > 1).length,
    failed
  });

  for (let index = 0; index < images.length; index += 1) {
    throwIfStopped();
    const extension = images[index].match(/\.(jpe?g|png|webp)\?/i)?.[1] || "jpg";
    try {
      const filename = `${folder}/${gallery}/${String(index + 1).padStart(5, "0")}.${extension}`;
      const downloadId = await chrome.downloads.download({
        url: images[index],
        filename,
        conflictAction: "uniquify",
        saveAs: false
      });
      activeDownloadIds.add(downloadId);
      await debugLog("download.created", "Chrome accepted download.", {
        index,
        downloadId,
        filename,
        url: images[index]
      });
      downloaded += 1;
    } catch (error) {
      if (error instanceof StopRequestedError) throw error;
      failed += 1;
      await debugLog("download.create_failed", "Chrome rejected download.", {
        index,
        url: images[index],
        error: errorDetails(error)
      }, "error");
    }

    await updateState({
      phase: "downloading",
      message: "Downloading images...",
      photoLinks: message.links.length,
      resolved: images.length,
      downloaded,
      failed
    });
  }

  await updateState({
    phase: "complete",
    message: `Complete. Downloaded ${downloaded} unique images.`,
    photoLinks: message.links.length,
    resolved: images.length,
    downloaded,
    failed
  });
  await debugLog("run.complete", "Resolve and download job completed.", {
    photoLinks: message.links.length,
    uniqueImages: images.length,
    downloaded,
    failed
  });
}

async function runImageDownload(message) {
  stopRequested = false;
  const folder = safeName(message.folder);
  const gallery = safeName(message.galleryName);
  const images = [...new Set(message.images || [])];
  let downloaded = 0;
  let failed = Number(message.failed) || 0;

  await debugLog("download.start", "Started downloading authenticated image URLs.", {
    folder,
    gallery,
    images: images.length,
    photoLinks: message.photoLinks
  });

  for (let index = 0; index < images.length; index += 1) {
    throwIfStopped();
    const extension = new URL(images[index]).pathname.match(/\.(jpe?g|png|webp)$/i)?.[1] || "jpg";
    const filename = `${folder}/${gallery}/${String(index + 1).padStart(5, "0")}.${extension}`;

    try {
      const downloadId = await chrome.downloads.download({
        url: images[index],
        filename,
        conflictAction: "uniquify",
        saveAs: false
      });
      activeDownloadIds.add(downloadId);
      downloaded += 1;
      await debugLog("download.created", "Chrome accepted authenticated image download.", {
        index,
        downloadId,
        filename,
        url: images[index]
      });
    } catch (error) {
      failed += 1;
      await debugLog("download.create_failed", "Chrome rejected authenticated image download.", {
        index,
        filename,
        url: images[index],
        error: errorDetails(error)
      }, "error");
    }

    await updateState({
      phase: "downloading",
      message: "Downloading authenticated images...",
      photoLinks: message.photoLinks,
      images: images.length,
      downloaded,
      failed
    });
  }

  await updateState({
    phase: "complete",
    message: `Complete. Started ${downloaded} unique image downloads.`,
    photoLinks: message.photoLinks,
    images: images.length,
    downloaded,
    failed
  });
  await debugLog("download.complete", "Finished creating authenticated image downloads.", {
    images: images.length,
    downloaded,
    failed
  });
}

async function waitForTabComplete(tabId, timeoutMs = 30_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    throwIfStopped();
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === "complete") return;
    await sleep(250);
  }
  throw new Error("Timed out waiting for Facebook photo tab.");
}

async function inspectResolverTab(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: "PING" });
  } catch {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content.js"]
    });
  }

  for (let attempt = 1; attempt <= 20; attempt += 1) {
    throwIfStopped();
    try {
      const result = await chrome.tabs.sendMessage(tabId, { type: "GET_FULL_SIZE_IMAGE" });
      if (result?.image?.url) return { ...result, attempts: attempt };
    } catch (error) {
      if (attempt === 20) throw error;
    }
    await sleep(500);
  }
  return null;
}

async function startDownload(url, filename, details = {}) {
  const downloadId = await chrome.downloads.download({
    url,
    filename,
    conflictAction: "uniquify",
    saveAs: false
  });
  activeDownloadIds.add(downloadId);
  await debugLog("download.created", "Chrome accepted full-size image download.", {
    downloadId,
    filename,
    url,
    ...details
  });
  return downloadId;
}

async function runPhotoTabResolver(message) {
  stopRequested = false;
  const folder = safeName(message.folder);
  const gallery = safeName(message.galleryName);
  const seenImages = new Set();
  let downloaded = 0;
  let failed = 0;

  await debugLog("tabs.start", "Started hidden-tab full-size resolver.", {
    links: message.links.length,
    folder,
    gallery
  });

  for (let index = 0; index < message.links.length; index += 1) {
    throwIfStopped();
    const link = message.links[index];
    try {
      const tab = await chrome.tabs.create({ url: link, active: false });
      resolverTabId = tab.id;
      await waitForTabComplete(tab.id);
      const result = await inspectResolverTab(tab.id);
      const image = result?.image;

      if (!image?.url) {
        failed += 1;
        await debugLog("tabs.image_missing", "No full-size displayed image found.", {
          index,
          link,
          result
        }, "error");
      } else if (seenImages.has(image.url)) {
        await debugLog("tabs.image_duplicate", "Skipped duplicate full-size image.", {
          index,
          link,
          image
        }, "warn");
      } else {
        seenImages.add(image.url);
        const extension = new URL(image.url).pathname.match(/\.(jpe?g|png|webp)$/i)?.[1] || "jpg";
        const filename = `${folder}/${gallery}/${String(index + 1).padStart(5, "0")}.${extension}`;
        await startDownload(image.url, filename, {
          index,
          photoPage: link,
          width: image.width,
          height: image.height,
          area: image.area,
          attempts: result.attempts
        });
        downloaded += 1;
      }
    } catch (error) {
      if (error instanceof StopRequestedError) throw error;
      failed += 1;
      await debugLog("tabs.exception", "Full-size photo-tab resolution failed.", {
        index,
        link,
        error: errorDetails(error)
      }, "error");
    } finally {
      if (resolverTabId != null) {
        await chrome.tabs.remove(resolverTabId).catch(() => {});
        resolverTabId = null;
      }
    }

    await updateState({
      phase: "resolving",
      message: "Opening photos and downloading full-size images...",
      photoLinks: message.links.length,
      resolved: index + 1,
      images: seenImages.size,
      downloaded,
      failed
    });
  }

  await updateState({
    phase: "complete",
    message: `Complete. Started ${downloaded} full-size image downloads.`,
    photoLinks: message.links.length,
    resolved: message.links.length,
    images: seenImages.size,
    downloaded,
    failed
  });
  await debugLog("tabs.complete", "Hidden-tab full-size resolver completed.", {
    links: message.links.length,
    uniqueImages: seenImages.size,
    downloaded,
    failed
  });
}

chrome.downloads.onChanged.addListener(async (delta) => {
  if (!delta.state && !delta.error && !delta.filename) return;
  const [item] = await chrome.downloads.search({ id: delta.id });
  if (delta.state?.current === "complete" || delta.state?.current === "interrupted") {
    activeDownloadIds.delete(delta.id);
  }
  await debugLog(
    delta.error ? "download.interrupted" : "download.changed",
    delta.error
      ? `Download interrupted: ${delta.error.current}`
      : `Download state changed: ${delta.state?.current || "filename changed"}`,
    {
      delta,
      item: item ? {
        id: item.id,
        url: item.url,
        finalUrl: item.finalUrl,
        filename: item.filename,
        state: item.state,
        error: item.error,
        bytesReceived: item.bytesReceived,
        totalBytes: item.totalBytes
      } : null
    },
    delta.error ? "error" : "info"
  );
});

async function stopAll() {
  stopRequested = true;
  if (resolverTabId != null) {
    await chrome.tabs.remove(resolverTabId).catch(() => {});
    resolverTabId = null;
  }
  const ids = [...activeDownloadIds];
  const results = await Promise.allSettled(ids.map((id) => chrome.downloads.cancel(id)));
  const cancelled = results.filter((result) => result.status === "fulfilled").length;
  activeDownloadIds.clear();

  await debugLog("run.stop_requested", "Stop requested by user.", {
    activeDownloads: ids.length,
    cancelled,
    cancelFailures: results.length - cancelled
  }, "warn");
  await updateState({
    phase: "stopped",
    message: `Stopped. Cancelled ${cancelled} active download${cancelled === 1 ? "" : "s"}.`
  });
  return { ok: true, cancelled };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === "DEBUG_LOG") {
    debugLog(
      message.entry.event,
      message.entry.message,
      message.entry.details,
      message.entry.level
    ).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message.type === "STOP_ALL") {
    stopAll().then(sendResponse);
    return true;
  }

  if (message.type === "DOWNLOAD_IMAGES") {
    runImageDownload(message)
      .then(() => sendResponse({ ok: true }))
      .catch(async (error) => {
        if (error instanceof StopRequestedError) {
          await updateState({ phase: "stopped", message: "Stopped by user." });
          sendResponse({ ok: true, stopped: true });
          return;
        }
        await debugLog("download.fatal", "Fatal authenticated download failure.", errorDetails(error), "error");
        await updateState({ phase: "error", message: `Download failed: ${error.message}` });
        sendResponse({ ok: false, error: error.message });
      });
    return true;
  }

  if (message.type === "RESOLVE_PHOTO_TABS") {
    runPhotoTabResolver(message)
      .then(() => sendResponse({ ok: true }))
      .catch(async (error) => {
        if (error instanceof StopRequestedError) {
          await debugLog("tabs.stopped", "Hidden-tab resolver stopped by user.", null, "warn");
          await updateState({ phase: "stopped", message: "Stopped by user." });
          sendResponse({ ok: true, stopped: true });
          return;
        }
        await debugLog("tabs.fatal", "Hidden-tab resolver failed.", errorDetails(error), "error");
        await updateState({ phase: "error", message: `Full-size resolver failed: ${error.message}` });
        sendResponse({ ok: false, error: error.message });
      });
    return true;
  }

  if (message.type !== "DOWNLOAD_PHOTOS") return;

  runDownload(message)
    .then(() => sendResponse({ ok: true }))
    .catch(async (error) => {
      if (error instanceof StopRequestedError) {
        await debugLog("run.stopped", "Job stopped by user.", {
          activeDownloads: activeDownloadIds.size
        }, "warn");
        await updateState({
          phase: "stopped",
          message: "Stopped by user."
        });
        sendResponse({ ok: true, stopped: true });
        return;
      }
      await debugLog("run.fatal", "Fatal job failure.", errorDetails(error), "error");
      await updateState({
        phase: "error",
        message: `Download failed: ${error.message}`
      });
      sendResponse({ ok: false, error: error.message });
    });

  return true;
});
