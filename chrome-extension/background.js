// ChatVault Exporter 后台服务脚本
// 点击扩展图标：
//   A. 当前标签就是 ChatGPT  —— 直接向内容脚本握手，打开「选择要导出的聊天」；
//   B. 已有其他 ChatGPT 标签 —— 激活该标签后握手打开选择页，不再新建标签；
//   C. 没有 ChatGPT 标签     —— 新建 chatgpt.com，等导航完成且内容脚本就绪后自动打开选择页；
//   D. 页面长时间未就绪      —— 有上限重试，超时后给出中文提示，绝不无限重试或重复建标签。
// 定时提醒功能已移除（不再有 alarms / 设置存储）。

const CHATGPT_URL = 'https://chatgpt.com/';
const EXPECTED_EXPORTER_VERSION = '1.5.0'; // 与 content script 握手（为兼容旧版本保留，勿改）
// fallback 注入的文件路径直接取自 manifest 的 content_scripts 声明（相对扩展根目录），
// 避免硬编码路径与 manifest / 仓库真实文件漂移。
const CONTENT_SCRIPTS = chrome.runtime.getManifest().content_scripts?.[0]?.js
    || ['content/inject-exporter.js', 'content/auto-export.js'];
const MATCH_URLS = [
    'https://chatgpt.com/*',
    'https://*.chatgpt.com/*',
    'https://chat.openai.com/*',
    'https://*.openai.com/*'
];
const NAV_TIMEOUT_MS = 30000;   // 等待新标签导航完成的上限
const READY_TIMEOUT_MS = 15000; // 内容脚本握手（含重试）的总上限
const RETRY_INTERVAL_MS = 400;  // 握手重试间隔
const FALLBACK_AFTER_MS = 4000; // 自动注入久未就绪时才允许 executeScript fallback（仅一次）

const isSupportedPage = (url) => /^https:\/\/(.*\.)?(chatgpt\.com|chat\.openai\.com)/.test(url || '');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const abortedError = () => Object.assign(new Error('目标标签已关闭'), { aborted: true });

const isNoReceiverError = (err) => {
    const message = err?.message || String(err || '');
    return message.includes('Receiving end does not exist') || message.includes('Could not establish connection');
};
const isTabGoneError = (err) => (err?.message || String(err || '')).includes('No tab with id');

// 同一次点击只允许一个等待流程；重复点击复用进行中的流程（聚焦其目标标签），
// 不会注册重复监听器、创建第二个标签或第二个等待循环。
let activeFlow = null;

chrome.action.onClicked.addListener((tab) => {
    if (activeFlow) {
        if (activeFlow.tabId != null) activateTab(activeFlow.tabId).catch(() => {});
        return;
    }
    const flow = { tabId: tab?.id ?? null };
    activeFlow = flow;
    runOpenPickerFlow(tab, flow)
        .catch((error) => {
            if (error?.aborted) return; // 用户中途关闭了目标标签，静默结束
            console.error('[ChatVault Exporter] 打开选择页失败:', error);
            showFailureNotice();
        })
        .finally(() => {
            if (activeFlow === flow) activeFlow = null;
        });
});

async function runOpenPickerFlow(tab, flow) {
    // 情况 A：当前标签就是 ChatGPT
    if (tab && isSupportedPage(tab.url)) {
        flow.tabId = tab.id;
        await openPickerWhenReady(tab.id);
        return;
    }
    // 情况 B：已有其他 ChatGPT 标签 —— 优先激活复用，不无意义地再开新标签
    const existing = await chrome.tabs.query({ url: MATCH_URLS });
    if (existing.length) {
        const target = existing.find((t) => t.active) || existing[0];
        flow.tabId = target.id;
        await activateTab(target.id);
        await openPickerWhenReady(target.id);
        return;
    }
    // 情况 C：没有任何 ChatGPT 标签 —— 新建标签，等导航完成后握手
    const newTab = await chrome.tabs.create({ url: CHATGPT_URL });
    flow.tabId = newTab.id;
    await waitForNavigation(newTab.id);
    await openPickerWhenReady(newTab.id);
}

async function activateTab(tabId) {
    const tab = await chrome.tabs.update(tabId, { active: true });
    if (tab?.windowId != null) {
        await chrome.windows.update(tab.windowId, { focused: true });
    }
}

// 等待新标签完成导航（status === 'complete'），并确认最终 URL 仍属于
// manifest 已允许的 ChatGPT 域名（新建后可能发生重定向）。
// 导航超时时不硬失败：交给握手阶段继续确认，由握手超时统一给出中文提示。
async function waitForNavigation(tabId) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw abortedError();
    if (tab.status === 'complete' && isSupportedPage(tab.url)) return;
    await new Promise((resolve, reject) => {
        const cleanup = () => {
            clearTimeout(timer);
            chrome.tabs.onUpdated.removeListener(onUpdated);
            chrome.tabs.onRemoved.removeListener(onRemoved);
        };
        const timer = setTimeout(() => {
            cleanup();
            resolve();
        }, NAV_TIMEOUT_MS);
        const onUpdated = (updatedTabId, changeInfo, updatedTab) => {
            if (updatedTabId !== tabId || changeInfo.status !== 'complete') return;
            cleanup();
            const finalUrl = updatedTab?.url || '';
            if (isSupportedPage(finalUrl)) resolve();
            else reject(new Error(`新标签被重定向到非 ChatGPT 页面: ${finalUrl || 'unknown'}`));
        };
        const onRemoved = (removedTabId) => {
            if (removedTabId !== tabId) return;
            cleanup();
            reject(abortedError());
        };
        chrome.tabs.onUpdated.addListener(onUpdated);
        chrome.tabs.onRemoved.addListener(onRemoved);
    });
}

// 优先依赖 manifest 声明的 content script 自动注入，向内容脚本发送
// OPEN_EXPORT_DIALOG 握手；接收端暂未就绪时按固定间隔做有上限重试，
// 一旦成功立即停止。仅当自动注入久未生效时才执行一次 executeScript
// fallback（文件路径取自 manifest，内容脚本自带版本守卫，不会重复绑定）。
async function openPickerWhenReady(tabId) {
    const start = Date.now();
    const deadline = start + READY_TIMEOUT_MS;
    let fallbackTried = false;
    for (;;) {
        try {
            const response = await chrome.tabs.sendMessage(tabId, { type: 'OPEN_EXPORT_DIALOG' });
            if (response?.ok) {
                if (response.version && response.version !== EXPECTED_EXPORTER_VERSION) {
                    console.warn('[ChatVault Exporter] 页面运行时版本非预期，命令已排队:', response.version);
                }
                return; // 内容脚本已接收并把 OPEN_DIALOG 排队给页面运行时
            }
        } catch (error) {
            if (isTabGoneError(error)) throw abortedError();
            if (!isNoReceiverError(error)) throw error;
            // 接收端暂未就绪：落入下方的有上限重试
        }
        if (Date.now() >= deadline) break;
        if (!fallbackTried && Date.now() - start >= FALLBACK_AFTER_MS) {
            fallbackTried = true;
            try {
                await chrome.scripting.executeScript({ target: { tabId }, files: CONTENT_SCRIPTS });
            } catch (error) {
                // fallback 注入失败（例如安装的扩展包缺少文件）不阻断后续重试，
                // 超时后由外层统一给出中文提示
                console.warn('[ChatVault Exporter] 内容脚本 fallback 注入失败:', error);
            }
        }
        await sleep(RETRY_INTERVAL_MS);
    }
    throw new Error(`等待内容脚本就绪超时（${READY_TIMEOUT_MS}ms）`);
}

// 情况 D：超时或失败时的用户可见提示（不依赖页面注入，因此走系统通知）
function showFailureNotice() {
    chrome.notifications.create({
        type: 'basic',
        iconUrl: 'icons/icon128.png',
        title: 'ChatVault Exporter',
        message: 'ChatGPT 页面已打开，但导出器未能启动。请确认已经登录，然后刷新页面重试。'
    });
}
