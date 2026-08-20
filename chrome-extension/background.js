// ChatVault Exporter 后台服务脚本
// 点击扩展图标：当前标签是 ChatGPT 则直接打开「选择要导出的聊天」；
// 否则打开 chatgpt.com，待页面加载并完成内容脚本注入后自动打开选择页。
// 定时提醒功能已移除（不再有 alarms / notifications / 设置存储）。

const CHATGPT_URL = 'https://chatgpt.com/';
const EXPECTED_EXPORTER_VERSION = '1.5.0'; // 与 content script 握手（为兼容旧版本保留，勿改）
const CONTENT_SCRIPTS = ['content/inject-exporter.js', 'content/auto-export.js'];
const NEW_TAB_OPEN_TIMEOUT_MS = 30000;

const isSupportedPage = (url) => /^https:\/\/(.*\.)?(chatgpt\.com|chat\.openai\.com)/.test(url || '');

chrome.action.onClicked.addListener(async (tab) => {
    try {
        if (tab && isSupportedPage(tab.url)) {
            await openPickerInTab(tab.id);
        } else {
            // 非支持页面：打开 ChatGPT，加载完成后自动打开选择页（不静默失败）
            const newTab = await chrome.tabs.create({ url: CHATGPT_URL });
            openPickerWhenTabReady(newTab.id);
        }
    } catch (error) {
        console.error('[ChatVault Exporter] 打开选择页失败:', error);
        // 最后的可见兜底：直接打开 ChatGPT 首页，绝不做无反馈的静默失败
        await chrome.tabs.create({ url: CHATGPT_URL });
    }
});

// 向已打开的 ChatGPT 标签发送 OPEN_DIALOG；失败时补注内容脚本后重试
async function openPickerInTab(tabId) {
    const isNoReceiverError = (err) => {
        const message = err?.message || String(err || '');
        return message.includes('Receiving end does not exist') || message.includes('Could not establish connection');
    };
    try {
        const response = await chrome.tabs.sendMessage(tabId, { type: 'OPEN_EXPORT_DIALOG' });
        if (response?.version === EXPECTED_EXPORTER_VERSION) return;
    } catch (error) {
        if (!isNoReceiverError(error)) {
            console.warn('[ChatVault Exporter] 首次连接内容脚本失败，尝试注入后重试:', error);
        }
    }
    await chrome.scripting.executeScript({ target: { tabId }, files: CONTENT_SCRIPTS });
    await new Promise((resolve) => setTimeout(resolve, 400));
    const response = await chrome.tabs.sendMessage(tabId, { type: 'OPEN_EXPORT_DIALOG' });
    if (response?.version !== EXPECTED_EXPORTER_VERSION) {
        throw new Error(`页面仍在运行旧版导出器 (${response?.version || 'unknown'})`);
    }
}

// 新打开的 ChatGPT 标签：等待加载完成（manifest 声明的内容脚本会在 document_end 自动注入），
// 然后发送 OPEN_DIALOG，带有限重试与超时
function openPickerWhenTabReady(tabId) {
    let done = false;
    let retryTimer = null;
    const cleanup = () => {
        done = true;
        chrome.tabs.onUpdated.removeListener(onUpdated);
        if (retryTimer) clearTimeout(retryTimer);
    };
    const tryOpen = async (attempt = 1) => {
        if (done) return;
        try {
            await openPickerInTab(tabId);
            cleanup();
        } catch (error) {
            if (attempt >= 5) {
                console.error('[ChatVault Exporter] 新标签选择页打开失败（已重试）:', error);
                cleanup();
                return;
            }
            retryTimer = setTimeout(() => tryOpen(attempt + 1), 1200);
        }
    };
    const onUpdated = (updatedTabId, changeInfo) => {
        if (updatedTabId === tabId && changeInfo.status === 'complete') tryOpen();
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    setTimeout(() => {
        if (!done) {
            console.warn('[ChatVault Exporter] 等待新标签加载超时');
            cleanup();
        }
    }, NEW_TAB_OPEN_TIMEOUT_MS);
}
