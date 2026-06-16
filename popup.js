const startButton = document.querySelector("#start");
const stopButton = document.querySelector("#stop");
const folderInput = document.querySelector("#folder");
const delaySelect = document.querySelector("#delay");
const status = document.querySelector("#status");
const debug = document.querySelector("#debug");
const copyDebugButton = document.querySelector("#copy-debug");
const saveDebugButton = document.querySelector("#save-debug");
const clearDebugButton = document.querySelector("#clear-debug");

function showState(state) {
  if (!state) return;
  const lines = [state.message || state.phase || "Working..."];
  if (state.photoLinks != null) lines.push(`Photo pages found: ${state.photoLinks}`);
  if (state.resolved != null) lines.push(`Resolved: ${state.resolved}`);
  if (state.images != null) lines.push(`Unique images: ${state.images}`);
  if (state.downloaded != null) lines.push(`Downloaded: ${state.downloaded}`);
  if (state.failed) lines.push(`Failed: ${state.failed}`);
  status.textContent = lines.join("\n");
}

function showDebug(entries = []) {
  debug.textContent = entries.length
    ? entries.map((entry) => {
        const details = entry.details ? `\n${JSON.stringify(entry.details, null, 2)}` : "";
        return `[${entry.time}] ${entry.level.toUpperCase()} ${entry.event}: ${entry.message}${details}`;
      }).join("\n\n")
    : "No debug entries.";
  debug.scrollTop = debug.scrollHeight;
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function ensureContentScript(tabId) {
  try {
    return await chrome.tabs.sendMessage(tabId, { type: "PING" });
  } catch {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content.js"]
    });
    return chrome.tabs.sendMessage(tabId, { type: "PING" });
  }
}

startButton.addEventListener("click", async () => {
  try {
    const tab = await activeTab();
    if (!tab?.id || !tab.url?.startsWith("https://www.facebook.com/")) {
      status.textContent = "Open a Facebook gallery first.";
      return;
    }

    status.textContent = "Connecting to Facebook gallery tab...";
    await ensureContentScript(tab.id);
    const folder = folderInput.value.trim() || "Facebook-Gallery";
    await chrome.storage.local.set({ folder, delay: delaySelect.value, debugLog: [] });
    const response = await chrome.tabs.sendMessage(tab.id, {
      type: "START_SCAN",
      folder,
      delay: Number(delaySelect.value)
    });
    showState(response);
  } catch (error) {
    status.textContent = `Could not start: ${error.message}`;
  }
});

stopButton.addEventListener("click", async () => {
  status.textContent = "Stopping scan, resolution, and active downloads...";
  const tab = await activeTab();
  const requests = [chrome.runtime.sendMessage({ type: "STOP_ALL" })];
  if (tab?.id) requests.push(chrome.tabs.sendMessage(tab.id, { type: "STOP_SCAN" }));
  const results = await Promise.allSettled(requests);
  const failed = results.filter((result) => result.status === "rejected");
  if (failed.length === results.length) {
    status.textContent = "Could not send stop request. Reload the extension.";
  }
});

chrome.storage.local.get(["folder", "delay", "state"], (saved) => {
  if (saved.folder) folderInput.value = saved.folder;
  if (saved.delay) delaySelect.value = saved.delay;
  showState(saved.state);
});

chrome.storage.local.get("debugLog", ({ debugLog = [] }) => showDebug(debugLog));

chrome.storage.onChanged.addListener((changes) => {
  if (changes.state) showState(changes.state.newValue);
  if (changes.debugLog) showDebug(changes.debugLog.newValue);
});

copyDebugButton.addEventListener("click", async () => {
  const { debugLog = [] } = await chrome.storage.local.get("debugLog");
  await navigator.clipboard.writeText(JSON.stringify(debugLog, null, 2));
  copyDebugButton.textContent = "Copied";
  setTimeout(() => { copyDebugButton.textContent = "Copy debug"; }, 1000);
});

saveDebugButton.addEventListener("click", async () => {
  const { debugLog = [] } = await chrome.storage.local.get("debugLog");
  const url = URL.createObjectURL(new Blob(
    [JSON.stringify(debugLog, null, 2)],
    { type: "application/json" }
  ));
  await chrome.downloads.download({
    url,
    filename: `facebook-gallery-debug-${Date.now()}.json`,
    saveAs: true
  });
  setTimeout(() => URL.revokeObjectURL(url), 5000);
});

clearDebugButton.addEventListener("click", async () => {
  await chrome.storage.local.set({ debugLog: [] });
});
