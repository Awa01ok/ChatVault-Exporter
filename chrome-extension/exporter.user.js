(function () {
    'use strict';

    // --- 配置与全局变量 ---
    const BASE_DELAY = 600;
    const JITTER = 400;
    const CONVERSATION_DETAIL_DELAY_BASE = 1000;
    const CONVERSATION_DETAIL_DELAY_JITTER = 800;
    const SEARCH_PERF_DEBUG = false; // 置 true 后在控制台输出每次搜索的 filter/render 耗时
    const PAGE_LIMIT = 100;
    const MAX_LIST_PAGES = 200; // 列表分页安全上限：防止接口重复返回同一页导致死循环
    const PROJECT_SIDEBAR_PREVIEW = 5;
    const PROJECT_SIDEBAR_LIMIT = 50;
    let accessToken = null;
    let capturedWorkspaceIds = new Set(); // 使用Set存储网络拦截到的ID，确保唯一性
    let workspaceIdsLogged = false;

    // 一次性清理历史实验版本（auto-rate-limit / freeze-bisect）可能残留在长期存活
    // SPA 页面里的旧 runtime：停掉它的 timer/listener，避免旧监听器与新代码重复响应。
    // 不做任何持续的生命周期管理，仅此一次。
    const legacyRuntime = window.__CHATGPT_EXPORTER_RUNTIME__;
    if (legacyRuntime) {
        legacyRuntime.destroyed = true;
        try { legacyRuntime.cleanup?.(); } catch (_) {}
        window.__CHATGPT_EXPORTER_RUNTIME__ = null;
    }

    // --- 核心：网络拦截与信息捕获（只包装一次，防止重复注入时层层叠加） ---
    if (!window.__CHATGPT_EXPORTER_FETCH_WRAPPED__) {
        window.__CHATGPT_EXPORTER_FETCH_WRAPPED__ = true;
    (function interceptNetwork() {
        const rawFetch = window.fetch;
        window.fetch = async function (resource, options) {
            tryCaptureToken(options?.headers);
            if (options?.headers?.['ChatGPT-Account-Id']) {
                const id = options.headers['ChatGPT-Account-Id'];
                if (id && !capturedWorkspaceIds.has(id)) {
                    console.log('🎯 [Fetch] 捕获到 Workspace ID:', id);
                    capturedWorkspaceIds.add(id);
                }
            }
            return rawFetch.apply(this, arguments);
        };

        const rawOpen = XMLHttpRequest.prototype.open;
        XMLHttpRequest.prototype.open = function () {
            this.addEventListener('readystatechange', () => {
                if (this.readyState === 4) {
                    try {
                        tryCaptureToken(this.getRequestHeader('Authorization'));
                        const id = this.getRequestHeader('ChatGPT-Account-Id');
                        if (id && !capturedWorkspaceIds.has(id)) {
                            console.log('🎯 [XHR] 捕获到 Workspace ID:', id);
                            capturedWorkspaceIds.add(id);
                        }
                    } catch (_) {}
                }
            });
            return rawOpen.apply(this, arguments);
        };
    })();
    }

    function tryCaptureToken(header) {
        if (!header) return;
        const h = typeof header === 'string' ? header : header instanceof Headers ? header.get('Authorization') : header.Authorization || header.authorization;
        if (h?.startsWith('Bearer ')) {
        const token = h.slice(7);
        if (token && token.toLowerCase() !== 'dummy') {
            accessToken = token;
        }
        }
    }

    async function ensureAccessToken() {
        if (accessToken) return accessToken;
        try {
            const session = await (await fetch('/api/auth/session?unstable_client=true')).json();
            if (session.accessToken) {
                accessToken = session.accessToken;
                return accessToken;
            }
        } catch (_) {}
        alert('无法获取 Access Token。请刷新页面或打开任意一个对话后再试。');
        return null;
    }

    // --- 辅助函数 ---
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const jitter = () => BASE_DELAY + Math.random() * JITTER;
    // 列表分页请求之间的小间隔（串行请求保留，仅去掉不必要的长固定 delay）
    const LIST_PAGE_DELAY_BASE = 120;
    const LIST_PAGE_DELAY_JITTER = 80;
    const listPageJitter = () => LIST_PAGE_DELAY_BASE + Math.random() * LIST_PAGE_DELAY_JITTER;
    // 列表/metadata 请求专用超时（仅聊天目录加载使用；不影响 conversation detail 导出链路）
    const LIST_REQUEST_TIMEOUT_MS = 20000;
    async function listFetch(url, options = {}) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), LIST_REQUEST_TIMEOUT_MS);
        try {
            return await fetch(url, { ...options, signal: controller.signal });
        } catch (err) {
            if (err?.name === 'AbortError') {
                const e = new Error(`列表请求超时（${LIST_REQUEST_TIMEOUT_MS / 1000}s 无响应）`);
                e.isTimeout = true;
                throw e;
            }
            throw err;
        } finally {
            clearTimeout(timer);
        }
    }
    const conversationDetailJitter = () => CONVERSATION_DETAIL_DELAY_BASE + Math.random() * CONVERSATION_DETAIL_DELAY_JITTER;
    const sanitizeFilename = (name) => name.replace(/[\/\\?%*:|"<>]/g, '-').trim();
    const normalizeEpochSeconds = (value) => {
        if (!value) return 0;
        if (typeof value === 'number' && Number.isFinite(value)) {
            return value > 1e12 ? Math.floor(value / 1000) : value;
        }
        if (typeof value === 'string') {
            const parsed = Date.parse(value);
            if (!Number.isNaN(parsed)) {
                return Math.floor(parsed / 1000);
            }
        }
        return 0;
    };
    const formatTimestamp = (value) => {
        const seconds = normalizeEpochSeconds(value);
        if (!seconds) return '';
        const date = new Date(seconds * 1000);
        return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
    };
    const parseDateInputToEpoch = (value, isEnd = false) => {
        if (!value) return null;
        const parts = value.split('-').map(Number);
        if (parts.length !== 3 || parts.some(Number.isNaN)) return null;
        const [year, month, day] = parts;
        const date = isEnd
            ? new Date(year, month - 1, day, 23, 59, 59, 999)
            : new Date(year, month - 1, day, 0, 0, 0, 0);
        const epochMs = date.getTime();
        return Number.isNaN(epochMs) ? null : Math.floor(epochMs / 1000);
    };

    /**
     * [新增] 从Cookie中获取 oai-device-id
     * @returns {string|null} - 返回设备ID或null
     */
    function getOaiDeviceId() {
        const cookieString = document.cookie;
        const match = cookieString.match(/oai-did=([^;]+)/);
        return match ? match[1] : null;
    }

    function generateUniqueFilename(convData) {
        const convId = convData.conversation_id || '';
        const shortId = convId.includes('-') ? convId.split('-').pop() : (convId || Date.now().toString(36));
        let baseName = convData.title;
        if (!baseName || baseName.trim().toLowerCase() === 'new chat') {
            baseName = 'Untitled Conversation';
        }
        return `${sanitizeFilename(baseName)}_${shortId}.json`;
    }

    function generateMarkdownFilename(convData) {
        const jsonName = generateUniqueFilename(convData);
        return jsonName.endsWith('.json')
            ? `${jsonName.slice(0, -5)}.md`
            : `${jsonName}.md`;
    }

    const ATTACHMENT_EXPORT_VERSION = '1.5.0';
    const EXPORT_BUTTON_LABEL = `Export Conversations v${ATTACHMENT_EXPORT_VERSION}`;
    const MIME_EXTENSIONS = {
        'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp',
        'application/pdf': '.pdf', 'application/zip': '.zip', 'application/json': '.json',
        'text/plain': '.txt', 'text/csv': '.csv',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx'
    };

    function safeAttachmentName(value) {
        let name = String(value || 'attachment');
        try { name = decodeURIComponent(name); } catch (_) {}
        name = name.split(/[\\/]/).pop() || 'attachment';
        return name
            .replace(/[\u0000-\u001f\u007f]/g, '')
            .replace(/[\\/:*?"<>|]/g, '-')
            .replace(/^[. ]+|[. ]+$/g, '')
            .slice(0, 180) || 'attachment';
    }

    function addMimeExtension(filename, mimeType) {
        if (/\.[a-z0-9]{1,10}$/i.test(filename)) return filename;
        const mime = String(mimeType || '').split(';')[0].trim().toLowerCase();
        return filename + (MIME_EXTENSIONS[mime] || '');
    }

    function uniqueAttachmentName(filename, usedNames) {
        const safe = safeAttachmentName(filename);
        if (!usedNames.has(safe)) {
            usedNames.add(safe);
            return safe;
        }
        const dot = safe.lastIndexOf('.');
        const base = dot > 0 ? safe.slice(0, dot) : safe;
        const extension = dot > 0 ? safe.slice(dot) : '';
        let index = 2;
        while (usedNames.has(`${base}_${index}${extension}`)) index++;
        const result = `${base}_${index}${extension}`;
        usedNames.add(result);
        return result;
    }

    function extractFileId(pointer) {
        if (typeof pointer !== 'string') return null;
        const match = pointer.match(/file[-_][a-z0-9]+/i);
        return match ? match[0] : null;
    }

    function collectVisibleAttachments(convData) {
        const references = new Map();
        const add = (reference) => {
            const key = reference.kind === 'sandbox'
                ? `sandbox:${reference.messageId}:${reference.sandboxPath}`
                : `file:${reference.fileId}`;
            if (!references.has(key)) references.set(key, reference);
        };

        Object.values(convData?.mapping || {}).forEach(node => {
            const message = node?.message;
            if (!message) return;
            const role = message.author?.role;
            if (role !== 'user' && role !== 'assistant' && role !== 'tool') return;
            if (message.metadata?.is_visually_hidden_from_conversation) return;

            if (role === 'user') {
                (message.metadata?.attachments || []).forEach(attachment => {
                    const fileId = attachment?.id || attachment?.file_id;
                    if (!fileId) return;
                    add({
                        kind: 'file', fileId, messageId: message.id,
                        ownerRole: role,
                        name: attachment.name || fileId,
                        mimeType: attachment.mime_type || '',
                        isImage: /^image\//i.test(attachment.mime_type || '')
                    });
                });
            }

            (message.content?.parts || []).forEach(part => {
                if (part && typeof part === 'object' && part.asset_pointer && /image|canvas|audio|video/i.test(part.content_type || '')) {
                    const isGeneratedToolImage = role === 'tool' && Boolean(part.metadata?.dalle || part.metadata?.generation);
                    if (role === 'tool' && !isGeneratedToolImage) return;
                    const fileId = extractFileId(part.asset_pointer);
                    if (fileId) {
                        add({
                            kind: 'file', fileId, messageId: message.id,
                            ownerRole: role,
                            name: isGeneratedToolImage ? 'generated_image' : (/image/i.test(part.content_type || '') ? 'image' : fileId),
                            mimeType: '', isImage: /image/i.test(part.content_type || '')
                        });
                    }
                }
                const text = typeof part === 'string' ? part : part?.text;
                if (role !== 'assistant' || typeof text !== 'string') return;
                for (const match of text.matchAll(/\]\((sandbox:[^)]+)\)/gi)) {
                    const sandboxPath = match[1];
                    add({
                        kind: 'sandbox', sandboxPath, messageId: message.id,
                        ownerRole: role,
                        name: sandboxPath.split('/').pop() || 'generated_file',
                        mimeType: '', isImage: /\.(?:png|jpe?g|gif|webp|svg)$/i.test(sandboxPath)
                    });
                }
            });
        });
        return Array.from(references.values());
    }

    function attachmentHeaders(workspaceId) {
        const headers = {
            'Authorization': `Bearer ${accessToken}`,
            'oai-device-id': getOaiDeviceId()
        };
        const resolvedWorkspaceId = resolveWorkspaceId(workspaceId);
        if (resolvedWorkspaceId) headers['ChatGPT-Account-Id'] = resolvedWorkspaceId;
        return headers;
    }

    async function fetchAttachmentBinary(reference, convData, workspaceId) {
        const headers = attachmentHeaders(workspaceId);
        let metadataUrl;
        if (reference.kind === 'sandbox') {
            const conversationId = convData?.conversation_id || convData?.id;
            if (!conversationId || !reference.messageId) throw new Error('missing conversation/message id');
            const query = new URLSearchParams({
                message_id: reference.messageId,
                sandbox_path: reference.sandboxPath.replace(/^sandbox:/i, '')
            });
            metadataUrl = `/backend-api/conversation/${encodeURIComponent(conversationId)}/interpreter/download?${query}`;
        } else {
            metadataUrl = `/backend-api/files/download/${encodeURIComponent(reference.fileId)}?inline=false`;
        }

        const metadataResponse = await fetch(metadataUrl, { credentials: 'include', headers });
        if (!metadataResponse.ok) throw new Error(`metadata HTTP ${metadataResponse.status}`);
        const contentType = metadataResponse.headers.get('content-type') || '';
        if (!contentType.includes('json')) {
            const directName = addMimeExtension(reference.name, contentType);
            return { data: new Uint8Array(await metadataResponse.arrayBuffer()), filename: directName };
        }

        const metadata = await metadataResponse.json();
        const downloadUrl = metadata.download_url || metadata.url;
        if (!downloadUrl) throw new Error('download_url missing or expired');
        const parsedUrl = new URL(downloadUrl, location.origin);
        const sameOrigin = parsedUrl.origin === location.origin;
        const response = await fetch(parsedUrl.href, sameOrigin
            ? { credentials: 'include', headers }
            : {});
        if (!response.ok) throw new Error(`binary HTTP ${response.status}`);
        const mimeType = response.headers.get('content-type') || reference.mimeType || '';
        const filename = addMimeExtension(
            safeAttachmentName(metadata.file_name || metadata.filename || reference.name),
            mimeType
        );
        return { data: new Uint8Array(await response.arrayBuffer()), filename };
    }

    function encodeRelativePath(path) {
        return path.split('/').map(segment => encodeURIComponent(segment)).join('/');
    }

    async function appendAttachmentsToZip(target, convData, workspaceId) {
        const references = collectVisibleAttachments(convData);
        const failures = [];
        const files = [];
        const sandboxPaths = new Map();
        const usedNames = new Set();
        const folderName = generateUniqueFilename(convData).replace(/\.json$/i, '') + '_files';

        for (const reference of references) {
            try {
                const downloaded = await fetchAttachmentBinary(reference, convData, workspaceId);
                const filename = uniqueAttachmentName(downloaded.filename, usedNames);
                target.folder(folderName).file(filename, downloaded.data);
                const relativePath = encodeRelativePath(`${folderName}/${filename}`);
                files.push({
                    name: filename,
                    path: relativePath,
                    kind: reference.kind,
                    isImage: reference.isImage,
                    messageId: reference.messageId,
                    ownerRole: reference.ownerRole
                });
                if (reference.kind === 'sandbox') {
                    sandboxPaths.set(`${reference.messageId}|${reference.sandboxPath}`, relativePath);
                }
            } catch (error) {
                failures.push({
                    kind: reference.kind,
                    file_id: reference.fileId || null,
                    sandbox_path: reference.sandboxPath || null,
                    message_id: reference.messageId || null,
                    name: reference.name,
                    error: error?.message || String(error)
                });
            }
            await sleep(150);
        }
        return { detected: references.length, files, failures, sandboxPaths };
    }

    function replaceDownloadedSandboxLinks(text, sandboxPaths, messageId) {
        if (!text || !sandboxPaths) return text;
        return text.replace(/\]\((sandbox:[^)]+)\)/gi, (match, sandboxPath) => {
            const localPath = sandboxPaths.get(`${messageId}|${sandboxPath}`);
            return localPath ? `](${localPath})` : match;
        });
    }

    function cleanMessageContent(text) {
        if (!text) return '';
        return text
            .replace(/\uE200cite(?:\uE202turn\d+(?:search|view)\d+)+\uE201/gi, '')
            .replace(/cite(?:turn\d+(?:search|view)\d+)+/gi, '')
            .trim();
    }

    function processContentReferences(text, contentReferences) {
        if (!text || !Array.isArray(contentReferences) || contentReferences.length === 0) {
            return { text, footnotes: [] };
        }

        const references = contentReferences.filter(ref => ref && typeof ref.matched_text === 'string' && ref.matched_text.length > 0);
        if (references.length === 0) {
            return { text, footnotes: [] };
        }

        const getReferenceInfo = (ref) => {
            const item = Array.isArray(ref.items) ? ref.items[0] : null;
            const url = item?.url || (Array.isArray(ref.safe_urls) ? ref.safe_urls[0] : '') || '';
            const title = item?.title || '';
            let label = item?.attribution || '';
            if (!label && typeof ref.alt === 'string') {
                const match = ref.alt.match(/\[([^\]]+)\]\([^)]+\)/);
                if (match) label = match[1];
            }
            if (!label) label = title || url;
            return { url, title, label };
        };

        const footnotes = [];
        const footnoteIndexByKey = new Map();
        const citationRefs = references
            .filter(ref => ref.type === 'grouped_webpages')
            .sort((a, b) => {
                const aIdx = Number.isFinite(a.start_idx) ? a.start_idx : Number.MAX_SAFE_INTEGER;
                const bIdx = Number.isFinite(b.start_idx) ? b.start_idx : Number.MAX_SAFE_INTEGER;
                return aIdx - bIdx;
            });

        citationRefs.forEach(ref => {
            const info = getReferenceInfo(ref);
            if (!info.url) return;
            const key = `${info.url}|${info.title}`;
            if (footnoteIndexByKey.has(key)) return;
            const index = footnotes.length + 1;
            footnoteIndexByKey.set(key, index);
            footnotes.push({ index, url: info.url, title: info.title, label: info.label });
        });

        const sortedByReplacement = references
            .slice()
            .sort((a, b) => {
                const aIdx = Number.isFinite(a.start_idx) ? a.start_idx : -1;
                const bIdx = Number.isFinite(b.start_idx) ? b.start_idx : -1;
                if (aIdx !== -1 || bIdx !== -1) {
                    return bIdx - aIdx;
                }
                return (b.matched_text?.length || 0) - (a.matched_text?.length || 0);
            });

        let output = text;
        sortedByReplacement.forEach(ref => {
            if (!ref?.matched_text || ref.type === 'sources_footnote') return;
            let replacement = '';
            if (ref.type === 'grouped_webpages') {
                const info = getReferenceInfo(ref);
                if (info.url) {
                    const key = `${info.url}|${info.title}`;
                    const index = footnoteIndexByKey.get(key);
                    replacement = index ? `([${info.label}][${index}])` : (ref.alt || '');
                } else {
                    replacement = ref.alt || '';
                }
            } else {
                replacement = ref.alt || '';
            }

            if (Number.isFinite(ref.start_idx) && Number.isFinite(ref.end_idx)) {
                if (output.slice(ref.start_idx, ref.end_idx) === ref.matched_text) {
                    output = output.slice(0, ref.start_idx) + replacement + output.slice(ref.end_idx);
                    return;
                }
            }
            output = output.split(ref.matched_text).join(replacement);
        });

        return { text: output, footnotes };
    }

    function extractConversationMessages(convData, attachmentResult = null) {
        const mapping = convData?.mapping;
        if (!mapping) return [];

        const messages = [];
        const mappingKeys = Object.keys(mapping);
        const rootId = mapping['client-created-root']
            ? 'client-created-root'
            : mappingKeys.find(id => !mapping[id]?.parent) || mappingKeys[0];
        const visited = new Set();

        const traverse = (nodeId) => {
            if (!nodeId || visited.has(nodeId)) return;
            visited.add(nodeId);
            const node = mapping[nodeId];
            if (!node) return;

            const msg = node.message;
            if (msg) {
                const author = msg.author?.role;
                const isHidden = msg.metadata?.is_visually_hidden_from_conversation ||
                    msg.metadata?.is_contextual_answers_system_message;
                if ((author === 'user' || author === 'assistant') && !isHidden) {
                    const content = msg.content;
                    if ((content?.content_type === 'text' || content?.content_type === 'multimodal_text') && Array.isArray(content.parts)) {
                        const rawText = content.parts
                            .map(part => typeof part === 'string' ? part : (part?.text ?? ''))
                            .filter(Boolean)
                            .join('\n');
                        const contentReferences = msg.metadata?.content_references || [];
                        let processedText = rawText;
                        let footnotes = [];
                        if (Array.isArray(contentReferences) && contentReferences.length > 0) {
                            const processed = processContentReferences(rawText, contentReferences);
                            processedText = processed.text;
                            footnotes = processed.footnotes;
                        }
                        const cleaned = cleanMessageContent(
                            replaceDownloadedSandboxLinks(processedText, attachmentResult?.sandboxPaths, msg.id)
                        );
                        const attachmentLines = (attachmentResult?.files || [])
                            .filter(file => file.messageId === msg.id && file.kind !== 'sandbox')
                            .map(file => {
                                const label = file.name.replace(/[\[\]]/g, '\\$&');
                                return file.isImage ? `![${label}](${file.path})` : `📎 [${label}](${file.path})`;
                            });
                        const renderedContent = [cleaned, ...attachmentLines].filter(Boolean).join('\n\n');
                        if (renderedContent) {
                            messages.push({
                                role: author,
                                content: renderedContent,
                                messageId: msg.id,
                                create_time: msg.create_time || null,
                                footnotes
                            });
                        }
                    }
                }
            }

            if (Array.isArray(node.children)) {
                node.children.forEach(childId => traverse(childId));
            }
        };

        if (rootId) {
            traverse(rootId);
        } else {
            mappingKeys.forEach(traverse);
        }

        return messages;
    }

    function convertConversationToMarkdown(convData, attachmentResult = null) {
        const messages = extractConversationMessages(convData, attachmentResult);
        const mdLines = messages.length === 0
            ? ['# Conversation', 'No visible user or assistant messages were exported.', '']
            : [];
        messages.forEach(msg => {
            const roleLabel = msg.role === 'user' ? '# User' : '# Assistant';
            mdLines.push(roleLabel);
            mdLines.push(msg.content);
            if (Array.isArray(msg.footnotes) && msg.footnotes.length > 0) {
                mdLines.push('');
                msg.footnotes
                    .slice()
                    .sort((a, b) => a.index - b.index)
                    .forEach(note => {
                        if (!note.url) return;
                        const title = note.title ? ` "${note.title}"` : '';
                        mdLines.push(`[${note.index}]: ${note.url}${title}`);
                    });
            }
            mdLines.push('');
        });

        const additionalFiles = (attachmentResult?.files || [])
            .filter(file => file.kind !== 'sandbox' && file.ownerRole !== 'user' && file.ownerRole !== 'assistant');
        if (additionalFiles.length > 0) {
            mdLines.push('# Attachments', '');
            additionalFiles.forEach(file => {
                const label = file.name.replace(/[\[\]]/g, '\\$&');
                mdLines.push(file.isImage ? `![${label}](${file.path})` : `- [${label}](${file.path})`);
            });
            mdLines.push('');
        }

        return mdLines.join('\n').trim() + '\n';
    }

    function downloadFile(blob, filename) {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(a.href);
    }

    // --- 导出流程核心逻辑 ---
    function getExportButton() {
        let btn = document.getElementById('gpt-rescue-btn');
        if (!btn) {
            btn = document.createElement('button');
            btn.id = 'gpt-rescue-btn';
            Object.assign(btn.style, {
                position: 'fixed', bottom: '24px', right: '24px', zIndex: '99997',
                padding: '10px 14px', borderRadius: '8px', border: 'none', cursor: 'pointer',
                fontWeight: 'bold', background: '#10a37f', color: '#fff', fontSize: '14px',
                boxShadow: '0 3px 12px rgba(0,0,0,.15)', userSelect: 'none'
            });
            btn.textContent = EXPORT_BUTTON_LABEL;
            document.body.appendChild(btn);
        }
        if (!btn.disabled) btn.textContent = EXPORT_BUTTON_LABEL;
        btn.onclick = showExportDialog;
        btn.dataset.exporterVersion = ATTACHMENT_EXPORT_VERSION;
        btn.title = `ChatGPT Exporter v${ATTACHMENT_EXPORT_VERSION}`;
        return btn;
    }

    async function addConversationToZip(target, convData, workspaceId, report = null) {
        target.file(generateUniqueFilename(convData), JSON.stringify(convData, null, 2));
        if (!report) {
            target.file(generateMarkdownFilename(convData), convertConversationToMarkdown(convData));
            return;
        }
        const attachmentResult = await appendAttachmentsToZip(target, convData, workspaceId);
        target.file(generateMarkdownFilename(convData), convertConversationToMarkdown(convData, attachmentResult));
        report.detected += attachmentResult.detected;
        report.downloaded += attachmentResult.files.length;
        report.failed += attachmentResult.failures.length;
        report.conversations.push({
            conversation_id: convData?.conversation_id || null,
            title: convData?.title || 'Untitled Conversation',
            detected: attachmentResult.detected,
            downloaded: attachmentResult.files,
            failures: attachmentResult.failures
        });
    }

    async function exportConversations(options = {}) {
        const {
            mode = 'personal',
            workspaceId = null,
            conversationEntries = null,
            exportType = null,
            includeAttachments = false
        } = options;
        const btn = getExportButton();
        btn.disabled = true;

        if (!await ensureAccessToken()) {
            btn.disabled = false;
            btn.textContent = EXPORT_BUTTON_LABEL;
            return;
        }

        try {
            const zip = new JSZip();
            const attachmentReport = includeAttachments ? {
                exporter_version: ATTACHMENT_EXPORT_VERSION,
                generated_at: new Date().toISOString(),
                detected: 0,
                downloaded: 0,
                failed: 0,
                conversations: []
            } : null;
            const failedExportReport = {
                exporter_version: ATTACHMENT_EXPORT_VERSION,
                generated_at: new Date().toISOString(),
                failures: []
            };
            const recordConversationFailure = (entry, project, err, pending = false) => {
                failedExportReport.failures.push({
                    conversation_id: entry?.id || null,
                    title: entry?.title || 'Untitled Conversation',
                    project: project || entry?.projectTitle || null,
                    status: err?.status || null,
                    error: err?.message || String(err),
                    pending
                });
                console.warn(`[ChatGPT Exporter] 跳过对话 ${entry?.id || 'unknown'}: ${err?.message || err}`);
            };
            const makePendingError = () => {
                const e = new Error('429 限流，本次导出已停止；已完成部分已写入本地缓存');
                e.status = 429;
                return e;
            };
            // 用统一队列抓取一段条目（缓存优先 + 429 即停），返回 id -> convData
            const runSegment = async (segEntries, labelFn) => {
                const progressCb = (info) => {
                    if (info.type === 'paused') {
                        btn.textContent = '⏸️ 遇到 429 限流，已停止';
                        return;
                    }
                    labelFn(info);
                };
                const result = await runDetailFetchQueue(segEntries, workspaceId, progressCb);
                result.failed.forEach(({ entry, err }) => recordConversationFailure(entry, null, err));
                result.pending.forEach(entry => recordConversationFailure(entry, null, makePendingError(), true));
                return result;
            };

            if (Array.isArray(conversationEntries) && conversationEntries.length > 0) {
                const { data } = await runSegment(conversationEntries, (info) => {
                    const done = info.cachedCount + info.index + 1;
                    const total = info.cachedCount + info.total;
                    const label = info.entry?.title ? info.entry.title.slice(0, 12) : '对话';
                    btn.textContent = `📥 ${label} (${done}/${total})`;
                });
                // ZIP 组装：仅使用缓存命中 + 本次新获取的数据，不再请求网络
                for (const entry of conversationEntries) {
                    const convData = data.get(entry.id);
                    if (!convData) continue;
                    const target = entry?.projectTitle
                        ? zip.folder(sanitizeFilename(entry.projectTitle))
                        : zip;
                    await addConversationToZip(target, convData, workspaceId, attachmentReport);
                }
            } else {
                btn.textContent = '📂 获取项目外对话…';
                const orphanIds = await collectIds(btn, workspaceId, null);
                const orphanResult = await runSegment(orphanIds.map(id => ({ id })), (info) => {
                    btn.textContent = `📥 根目录 (${info.cachedCount + info.index + 1}/${info.cachedCount + info.total})`;
                });
                for (const entry of orphanIds.map(id => ({ id }))) {
                    const convData = orphanResult.data.get(entry.id);
                    if (!convData) continue;
                    await addConversationToZip(zip, convData, workspaceId, attachmentReport);
                }

                btn.textContent = '🔍 获取项目列表…';
                const projects = await getProjects(workspaceId);
                for (const project of projects) {
                    const projectFolder = zip.folder(sanitizeFilename(project.title));
                    btn.textContent = `📂 项目: ${project.title}`;
                    const projectConvIds = await collectIds(btn, workspaceId, project.id);
                    if (projectConvIds.length === 0) continue;

                    const projectEntries = projectConvIds.map(id => ({ id, projectTitle: project.title }));
                    const projectResult = await runSegment(projectEntries, (info) => {
                        btn.textContent = `📥 ${project.title.substring(0,10)}... (${info.cachedCount + info.index + 1}/${info.cachedCount + info.total})`;
                    });
                    for (const entry of projectEntries) {
                        const convData = projectResult.data.get(entry.id);
                        if (!convData) continue;
                        await addConversationToZip(projectFolder, convData, workspaceId, attachmentReport);
                    }
                }
            }

            if (attachmentReport) {
                zip.file('attachment-export-report.json', JSON.stringify(attachmentReport, null, 2));
            }
            if (failedExportReport.failures.length > 0) {
                zip.file('failed-export-report.json', JSON.stringify(failedExportReport, null, 2));
            }
            btn.textContent = '📦 生成 ZIP 文件…';
            const blob = await zip.generateAsync({ type: "blob", compression: "DEFLATE" });
            const date = new Date().toISOString().slice(0, 10);
            const selectionType = exportType || ((Array.isArray(conversationEntries) && conversationEntries.length > 0) ? 'selected' : 'full');
            let filename = '';
            if (selectionType === 'selected') {
                filename = mode === 'team'
                    ? `chatgpt_team_selected_${workspaceId}_${date}.zip`
                    : mode === 'project'
                        ? `chatgpt_project_selected_${date}.zip`
                        : `chatgpt_personal_selected_${date}.zip`;
            } else {
                filename = mode === 'team'
                    ? `chatgpt_team_backup_${workspaceId}_${date}.zip`
                    : mode === 'project'
                        ? `chatgpt_project_backup_${date}.zip`
                        : `chatgpt_personal_backup_${date}.zip`;
            }
            downloadFile(blob, filename);
            const attachmentSummary = attachmentReport
                ? `\n附件：检测 ${attachmentReport.detected}，成功 ${attachmentReport.downloaded}，失败 ${attachmentReport.failed}。`
                : '';
            const failureSummary = failedExportReport.failures.length > 0
                ? `\n对话导出失败 ${failedExportReport.failures.length} 条，详情见 failed-export-report.json。`
                : '';
            const pendingCount = failedExportReport.failures.filter(f => f.pending).length;
            const pendingSummary = pendingCount > 0
                ? `\n其中 ${pendingCount} 条因 429 限流未完成（已完成部分已写入本地缓存）；可稍后通过「选择对话导出」重新选择后以分批方式续传。`
                : '';
            alert(`✅ 导出完成！${attachmentSummary}${failureSummary}${pendingSummary}`);
            btn.textContent = '✅ 完成';

        } catch (e) {
            console.error("导出过程中发生严重错误:", e);
            alert(`导出失败: ${e.message}。详情请查看控制台（F12 -> Console）。`);
            btn.textContent = '⚠️ Error';
        } finally {
            setTimeout(() => {
                btn.disabled = false;
                btn.textContent = EXPORT_BUTTON_LABEL;
            }, 3000);        }
    }

    async function startExportProcess(mode, workspaceId, includeAttachments = false) {
        await exportConversations({ mode, workspaceId, includeAttachments });
    }

    async function startProjectSpaceExportProcess(workspaceId = null, includeAttachments = false) {
        try {
            const projectEntries = await listProjectSpaceConversations(workspaceId);
            if (projectEntries.length === 0) {
                alert('未找到项目空间对话。');
                return;
            }
            await exportConversations({
                mode: 'project',
                workspaceId,
                conversationEntries: projectEntries,
                exportType: 'full',
                includeAttachments
            });
        } catch (err) {
            console.error('导出项目空间失败:', err);
            alert(`导出项目空间失败: ${err.message}`);
        }
    }

    // 选择导出 = 创建持久化分批任务并打开任务面板；由「开始/继续导出」按钮手动驱动
    // 返回 true=已创建任务；false=用户在覆盖确认中取消（调用方据此保留选择草稿）
    async function startSelectiveExportProcess(mode, workspaceId, conversationEntries, includeAttachments = false, batchSize = 50) {
        const existing = loadExportTask();
        if (existing) {
            const prog = getTaskProgress(existing);
            if (prog.pending.length > 0
                && !confirm(`已存在未完成的导出任务（剩余 ${prog.pending.length} 条）。\n确定要清除它并开始新的导出任务吗？`)) {
                return false;
            }
        }
        const task = createExportTask({
            mode,
            workspaceId,
            includeAttachments,
            batchSize,
            entries: conversationEntries
        });
        saveExportTask(task);
        showExportTaskDialog();
        return true;
    }

    function startScheduledExport(options = {}) {
        const {
            mode = 'personal',
            workspaceId = null,
            autoConfirm = false,
            source = 'schedule',
            includeAttachments = false
        } = options;
        const proceed = async () => {
            try {
                if (mode === 'project') {
                    await startProjectSpaceExportProcess(workspaceId, includeAttachments);
                } else {
                    await startExportProcess(mode, workspaceId, includeAttachments);
                }
            } catch (err) {
                console.error('[ChatGPT Exporter] 自动导出失败:', err);
            }
        };

        if (autoConfirm) {
            proceed();
            return;
        }

        const modeLabel = mode === 'team' ? '团队' : mode === 'project' ? '项目' : '聊天';
        if (confirm(`Chrome 扩展请求导出 ${modeLabel} 对话（来源: ${source}）。是否开始？`)) {
            proceed();
        }
    }

    // --- API 调用函数 ---
    function normalizeProjectSpaceItem(item) {
        const rawGizmo = item?.gizmo?.gizmo || item?.gizmo || item;
        const display = rawGizmo?.display || item?.gizmo?.display || item?.display;
        const id = rawGizmo?.id || item?.gizmo?.id || item?.id;
        const title = display?.name || rawGizmo?.name || 'Untitled Project';
        if (!id) return null;
        return {
            id,
            title,
            conversations: item?.conversations?.items || []
        };
    }

    function resolveWorkspaceId(workspaceId) {
        if (workspaceId) return workspaceId;
        const match = document.cookie.match(/(?:^|; )_account=([^;]+)/);
        if (match?.[1]) return match[1];
        const detectedIds = detectAllWorkspaceIds();
        return detectedIds.length > 0 ? detectedIds[0] : null;
    }

    async function getProjectSpaces(workspaceId, options = {}) {
        const deviceId = getOaiDeviceId();
        if (!deviceId) {
            throw new Error('无法获取 oai-device-id，请确保已登录并刷新页面。');
        }
        const headers = {
            'Authorization': `Bearer ${accessToken}`,
            'oai-device-id': deviceId
        };
        const resolvedWorkspaceId = resolveWorkspaceId(workspaceId);
        if (resolvedWorkspaceId) { headers['ChatGPT-Account-Id'] = resolvedWorkspaceId; }

        const projects = new Map();
        let cursor = null;

        do {
            const query = new URLSearchParams();
            query.set('limit', String(PROJECT_SIDEBAR_LIMIT));
            if (options.conversationsPerGizmo !== undefined) {
                query.set('conversations_per_gizmo', String(options.conversationsPerGizmo));
            }
            if (options.ownedOnly !== undefined) {
                query.set('owned_only', options.ownedOnly ? 'true' : 'false');
            }
            if (cursor) {
                query.set('cursor', cursor);
            }

            const r = await fetch(`/backend-api/gizmos/snorlax/sidebar?${query.toString()}`, { headers });
            if (!r.ok) {
                throw new Error(`获取项目空间列表失败 (${r.status})`);
            }
            const data = await r.json();
            data.items?.forEach(item => {
                const project = normalizeProjectSpaceItem(item);
                if (project) {
                    projects.set(project.id, project);
                }
            });
            cursor = data.cursor || null;
            if (cursor) {
                await sleep(listPageJitter());
            }
        } while (cursor);

        return Array.from(projects.values());
    }

    async function getProjects(workspaceId) {
        if (!workspaceId) return [];
        try {
            const projects = await getProjectSpaces(workspaceId);
            return projects.map(({ id, title }) => ({ id, title }));
        } catch (err) {
            console.warn(`获取项目(Gizmo)列表失败 (${err?.message || err})`);
            return [];
        }
    }

    async function collectIds(btn, workspaceId, gizmoId) {
        const all = new Set();
        const deviceId = getOaiDeviceId();
        if (!deviceId) {
            throw new Error('无法获取 oai-device-id，请确保已登录并刷新页面。');
        }
        const headers = {
            'Authorization': `Bearer ${accessToken}`,
            'oai-device-id': deviceId
        };
        if (workspaceId) { headers['ChatGPT-Account-Id'] = workspaceId; }

        if (gizmoId) {
            let cursor = '0';
            do {
                const r = await fetch(`/backend-api/gizmos/${gizmoId}/conversations?cursor=${cursor}`, { headers });
                if (!r.ok) throw new Error(`列举项目对话列表失败 (${r.status})`);
                const j = await r.json();
                j.items?.forEach(it => all.add(it.id));
                cursor = j.cursor;
                await sleep(jitter());
            } while (cursor);
        } else {
            for (const is_archived of [false, true]) {
                let offset = 0, has_more = true, page = 0;
                do {
                    btn.textContent = `📂 项目外对话 (${is_archived ? 'Archived' : 'Active'} p${++page})`;
                    const r = await fetch(`/backend-api/conversations?offset=${offset}&limit=${PAGE_LIMIT}&order=updated${is_archived ? '&is_archived=true' : ''}`, { headers });
                    if (!r.ok) throw new Error(`列举项目外对话列表失败 (${r.status})`);
                    const j = await r.json();
                    if (j.items && j.items.length > 0) {
                        j.items.forEach(it => all.add(it.id));
                        has_more = j.items.length === PAGE_LIMIT;
                        offset += j.items.length;
                    } else {
                        has_more = false;
                    }
                    await sleep(jitter());
                } while (has_more);
            }
        }
        return Array.from(all);
    }

    function upsertConversationEntry(map, item, extra = {}) {
        if (!item?.id) return;
        const create_time = normalizeEpochSeconds(item.create_time || 0);
        const update_time = normalizeEpochSeconds(item.update_time || item.create_time || 0);
        // 项目归属只能由调用方（真实项目的 conversations 端点）给出。
        // 条目的 gizmo_id 也可能代表自定义 GPT，project_id 字符串同样无法验证，
        // 禁止据此推断项目——否则使用自定义 GPT 的普通聊天会被误归「未知项目」。
        const itemProjectId = extra.projectId || null;
        const entry = {
            id: item.id,
            title: item.title || 'Untitled Conversation',
            create_time,
            update_time,
            is_archived: item.is_archived ?? extra.is_archived ?? false,
            projectId: itemProjectId,
            projectTitle: extra.projectTitle || null
        };
        const existing = map.get(entry.id);
        if (!existing) {
            map.set(entry.id, entry);
            return;
        }
        if (!existing.projectTitle && entry.projectTitle) {
            existing.projectTitle = entry.projectTitle;
        }
        if (!existing.projectId && entry.projectId) {
            existing.projectId = entry.projectId;
        }
        if (!existing.create_time && entry.create_time) {
            existing.create_time = entry.create_time;
        }
        existing.is_archived = existing.is_archived || entry.is_archived;
        if ((entry.update_time || 0) > (existing.update_time || 0)) {
            existing.update_time = entry.update_time;
        }
        if (existing.title === 'Untitled Conversation' && entry.title) {
            existing.title = entry.title;
        }
    }

    // logLabel 仅用于 Console 日志区分来源（personal / projects / team:xxx），不改变请求行为
    async function listConversations(workspaceId, logLabel = 'list') {
        if (!await ensureAccessToken()) {
            throw new Error('无法获取 Access Token，请刷新页面或打开任意一个对话后再试。');
        }

        const deviceId = getOaiDeviceId();
        if (!deviceId) {
            throw new Error('无法获取 oai-device-id，请确保已登录并刷新页面。');
        }

        const headers = {
            'Authorization': `Bearer ${accessToken}`,
            'oai-device-id': deviceId
        };
        if (workspaceId) { headers['ChatGPT-Account-Id'] = workspaceId; }

        // --- 加载计时 ---
        const t0 = performance.now();
        const stats = { activePages: 0, archivedPages: 0, projectCount: 0, projectPages: 0, status429: 0, fetchMs: 0, delayMs: 0 };
        const trackedSleep = async (ms) => { stats.delayMs += ms; await sleep(ms); };

        const map = new Map();
        const addEntry = (item, extra = {}) => upsertConversationEntry(map, item, extra);

        for (const is_archived of [false, true]) {
            let offset = 0;
            let has_more = true;
            do {
                const pageNo = (is_archived ? stats.archivedPages : stats.activePages) + 1;
                if (pageNo > MAX_LIST_PAGES) {
                    console.warn(`[Exporter Picker] ${logLabel} 分页超过 ${MAX_LIST_PAGES} 页，强制停止（疑似接口异常）`);
                    break;
                }
                const ts = performance.now();
                const r = await listFetch(`/backend-api/conversations?offset=${offset}&limit=${PAGE_LIMIT}&order=updated${is_archived ? '&is_archived=true' : ''}`, { headers });
                stats.fetchMs += performance.now() - ts;
                if (r.status === 429) stats.status429++;
                if (!r.ok) {
                    const e = new Error(`列举对话列表失败 (HTTP ${r.status})`);
                    e.status = r.status;
                    throw e;
                }
                const j = await r.json();
                const pageCount = Array.isArray(j.items) ? j.items.length : 0;
                console.info(`[Exporter Picker] ${logLabel} page received: page=${pageNo} count=${pageCount} offset=${offset}`);
                if (pageCount > 0) {
                    const before = map.size;
                    j.items.forEach(it => addEntry(it, { is_archived }));
                    if (map.size === before) {
                        // 整页没有任何新 conversation ID：接口在重复返回同一页，停止分页
                        console.warn(`[Exporter Picker] ${logLabel} 第 ${pageNo} 页无新增 ID，停止分页 (offset=${offset})`);
                        has_more = false;
                    } else {
                        has_more = pageCount === PAGE_LIMIT;
                        offset += pageCount;
                    }
                } else {
                    has_more = false;
                }
                if (is_archived) stats.archivedPages++; else stats.activePages++;
                if (has_more) await trackedSleep(listPageJitter());
            } while (has_more);
        }

        if (workspaceId) {
            const projects = await getProjects(workspaceId);
            stats.projectCount = projects.length;
            for (const project of projects) {
                let cursor = '0';
                let prevCursor = null;
                let page = 0;
                do {
                    page++;
                    if (page > MAX_LIST_PAGES) {
                        console.warn(`[Exporter Picker] ${logLabel} 项目「${project.title}」分页超过 ${MAX_LIST_PAGES} 页，强制停止`);
                        break;
                    }
                    if (prevCursor !== null && cursor === prevCursor) {
                        // next cursor 与上一轮相同：接口不再前进，停止分页
                        console.warn(`[Exporter Picker] ${logLabel} 项目「${project.title}」cursor 未前进 (${cursor})，停止分页`);
                        break;
                    }
                    prevCursor = cursor;
                    const ts = performance.now();
                    const r = await listFetch(`/backend-api/gizmos/${project.id}/conversations?cursor=${cursor}`, { headers });
                    stats.fetchMs += performance.now() - ts;
                    if (r.status === 429) stats.status429++;
                    if (!r.ok) {
                        const e = new Error(`列举项目对话列表失败 (HTTP ${r.status})`);
                        e.status = r.status;
                        throw e;
                    }
                    const j = await r.json();
                    const pageCount = Array.isArray(j.items) ? j.items.length : 0;
                    console.info(`[Exporter Picker] ${logLabel} project page received: project=${project.title} page=${page} count=${pageCount}`);
                    // 注意：项目对话可能已在 /conversations 主列表中（此处仅补充 projectTitle），
                    // 因此本循环不用「无新增 ID」作为终止条件，只依赖 cursor 结束/重复/上限。
                    j.items?.forEach(it => addEntry(it, { projectId: project.id, projectTitle: project.title }));
                    cursor = j.cursor;
                    stats.projectPages++;
                    if (cursor) await trackedSleep(listPageJitter());
                } while (cursor);
            }
        }

        const result = Array.from(map.values())
            .sort((a, b) => (b.update_time || 0) - (a.update_time || 0));
        console.info(`[ChatGPT Exporter] 列表加载完成: total=${((performance.now() - t0) / 1000).toFixed(1)}s, `
            + `/conversations active=${stats.activePages}页 archived=${stats.archivedPages}页, `
            + (workspaceId ? `/gizmos/*/conversations=${stats.projectPages}页 (${stats.projectCount} 个项目, 用于 projectTitle), ` : '')
            + `网络耗时=${(stats.fetchMs / 1000).toFixed(1)}s, 人为delay=${(stats.delayMs / 1000).toFixed(1)}s, 429=${stats.status429}次, 共 ${result.length} 条`);
        return result;
    }

    async function listProjectSpaceConversations(workspaceId) {
        if (!await ensureAccessToken()) {
            throw new Error('无法获取 Access Token，请刷新页面或打开任意一个对话后再试。');
        }

        const deviceId = getOaiDeviceId();
        if (!deviceId) {
            throw new Error('无法获取 oai-device-id，请确保已登录并刷新页面。');
        }

        const headers = {
            'Authorization': `Bearer ${accessToken}`,
            'oai-device-id': deviceId
        };
        const resolvedWorkspaceId = resolveWorkspaceId(workspaceId);
        if (resolvedWorkspaceId) { headers['ChatGPT-Account-Id'] = resolvedWorkspaceId; }

        const map = new Map();
        const t0 = performance.now();
        let projectPages = 0;
        let delayMs = 0;
        const projects = await getProjectSpaces(resolvedWorkspaceId, { conversationsPerGizmo: PROJECT_SIDEBAR_PREVIEW, ownedOnly: true });

        for (const project of projects) {
            let cursor = '0';
            let prevCursor = null;
            let page = 0;
            let fetched = false;
            do {
                page++;
                if (page > MAX_LIST_PAGES) {
                    console.warn(`[Exporter Picker] projects 项目「${project.title}」分页超过 ${MAX_LIST_PAGES} 页，强制停止`);
                    break;
                }
                if (prevCursor !== null && cursor === prevCursor) {
                    // next cursor 与上一轮相同：接口不再前进，停止分页
                    console.warn(`[Exporter Picker] projects 项目「${project.title}」cursor 未前进 (${cursor})，停止分页`);
                    break;
                }
                prevCursor = cursor;
                const r = await listFetch(`/backend-api/gizmos/${project.id}/conversations?cursor=${cursor}`, { headers });
                if (!r.ok) {
                    if (!fetched && Array.isArray(project.conversations) && project.conversations.length > 0) {
                        console.warn(`项目空间对话列表请求失败 (${r.status})，使用侧边栏返回的预览对话。`);
                        project.conversations.forEach(item => upsertConversationEntry(map, item, {
                            projectId: project.id,
                            projectTitle: project.title
                        }));
                        cursor = null;
                        break;
                    }
                    const e = new Error(`列举项目空间对话列表失败 (HTTP ${r.status})`);
                    e.status = r.status;
                    throw e;
                }
                const j = await r.json();
                const pageCount = Array.isArray(j.items) ? j.items.length : 0;
                console.info(`[Exporter Picker] projects page received: project=${project.title} page=${page} count=${pageCount}`);
                const before = map.size;
                j.items?.forEach(item => upsertConversationEntry(map, item, {
                    projectId: project.id,
                    projectTitle: project.title
                }));
                if (map.size === before && pageCount > 0) {
                    // 整页无新增 conversation ID：接口在重复返回同一页，停止分页
                    console.warn(`[Exporter Picker] projects 项目「${project.title}」第 ${page} 页无新增 ID，停止分页`);
                    break;
                }
                cursor = j.cursor;
                fetched = true;
                projectPages++;
                if (cursor) {
                    const ms = listPageJitter();
                    delayMs += ms;
                    await sleep(ms);
                }
            } while (cursor);
        }

        const result = Array.from(map.values())
            .sort((a, b) => (b.update_time || 0) - (a.update_time || 0));
        console.info(`[ChatGPT Exporter] 项目空间列表加载完成: total=${((performance.now() - t0) / 1000).toFixed(1)}s, `
            + `/gizmos/*/conversations=${projectPages}页 (${projects.length} 个项目), 人为delay=${(delayMs / 1000).toFixed(1)}s, 共 ${result.length} 条`);
        return result;
    }

    async function getConversation(id, workspaceId) {
        const deviceId = getOaiDeviceId();
        if (!deviceId) {
            throw new Error('无法获取 oai-device-id，请确保已登录并刷新页面。');
        }
        const headers = {
            'Authorization': `Bearer ${accessToken}`,
            'oai-device-id': deviceId
        };
        const resolvedWorkspaceId = resolveWorkspaceId(workspaceId);
        if (resolvedWorkspaceId) { headers['ChatGPT-Account-Id'] = resolvedWorkspaceId; }

        const r = await fetch(`/backend-api/conversation/${id}`, { headers });
        if (r.ok) {
            const j = await r.json();
            j.__fetched_at = new Date().toISOString();
            return j;
        }

        if (r.status === 429) {
            // 429 不在此处重试，直接抛给上层：停止本次请求循环，进度保留，用户手动继续
            const err = new Error(`获取对话详情失败 conv ${id} (429 限流)`);
            err.status = 429;
            throw err;
        }

        const text = await r.text().catch(() => '');
        const err = new Error(`获取对话详情失败 conv ${id} (${r.status})${text ? ': ' + text.slice(0, 200) : ''}`);
        err.status = r.status;
        throw err;
    }

    // --- Conversation Detail 本地缓存 (IndexedDB) ---
    const CONV_CACHE_DB_NAME = 'chatgpt-exporter-cache';
    const CONV_CACHE_STORE = 'conversations';
    let convCacheDBPromise = null;

    function openConvCacheDB() {
        if (convCacheDBPromise) return convCacheDBPromise;
        convCacheDBPromise = new Promise((resolve, reject) => {
            const req = indexedDB.open(CONV_CACHE_DB_NAME, 1);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(CONV_CACHE_STORE)) {
                    db.createObjectStore(CONV_CACHE_STORE, { keyPath: 'conversationId' });
                }
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
        return convCacheDBPromise;
    }

    async function cacheGetConversation(id) {
        try {
            const db = await openConvCacheDB();
            return await new Promise((resolve, reject) => {
                const tx = db.transaction(CONV_CACHE_STORE, 'readonly');
                const req = tx.objectStore(CONV_CACHE_STORE).get(id);
                req.onsuccess = () => resolve(req.result || null);
                req.onerror = () => reject(req.error);
            });
        } catch (e) {
            console.warn('[ChatGPT Exporter] 读取对话缓存失败:', e);
            return null;
        }
    }

    async function cachePutConversation(entry, convData) {
        try {
            const db = await openConvCacheDB();
            const record = {
                conversationId: entry.id,
                title: convData?.title || entry.title || 'Untitled Conversation',
                projectTitle: entry.projectTitle || null,
                fetchedAt: new Date().toISOString(),
                update_time: normalizeEpochSeconds(entry.update_time || convData?.update_time || 0),
                convData
            };
            await new Promise((resolve, reject) => {
                const tx = db.transaction(CONV_CACHE_STORE, 'readwrite');
                tx.objectStore(CONV_CACHE_STORE).put(record);
                tx.oncomplete = () => resolve();
                tx.onerror = () => reject(tx.error);
            });
        } catch (e) {
            console.warn('[ChatGPT Exporter] 写入对话缓存失败:', e);
        }
    }

    // 元数据 update_time 未变化时缓存有效；没有 update_time 时无法判断，保守重新请求
    function isCacheFresh(cached, entry) {
        if (!cached || !cached.convData) return false;
        const entryUpdate = normalizeEpochSeconds(entry.update_time || 0);
        if (!entryUpdate) return false;
        const cachedUpdate = normalizeEpochSeconds(cached.update_time || cached.convData?.update_time || 0);
        return cachedUpdate >= entryUpdate;
    }

    // --- 分批导出任务状态 (localStorage 持久化，刷新/重启浏览器不丢失) ---
    const EXPORT_TASK_KEY = 'chatgpt_exporter_task';

    function saveExportTask(task) {
        try {
            localStorage.setItem(EXPORT_TASK_KEY, JSON.stringify(task));
        } catch (e) {
            console.warn('[ChatGPT Exporter] 保存导出任务状态失败:', e);
        }
    }

    function loadExportTask() {
        try {
            const raw = localStorage.getItem(EXPORT_TASK_KEY);
            if (!raw) return null;
            const task = JSON.parse(raw);
            if (!task || !Array.isArray(task.conversations) || task.conversations.length === 0) return null;
            if (!Array.isArray(task.exportedIds)) task.exportedIds = [];
            if (!Array.isArray(task.failed)) task.failed = [];
            if (!Array.isArray(task.partBuffer)) task.partBuffer = []; // 当前 Part 已累计成功、尚未生成 ZIP 的 id
            if (!Array.isArray(task.completedParts)) task.completedParts = []; // 已生成 ZIP 的 {part, count} 记录（完成态展示用）
            if (!task.nextPart) task.nextPart = 1;
            if (!task.batchSize) task.batchSize = 50;
            if (!task.status) task.status = 'idle'; // idle / running / paused / complete
            // 废弃旧 scheduler 状态：历史遗留的 rate_limited / nextRetryAt / cooldownMs 一律归零
            if (task.status === 'rate_limited') task.status = 'paused';
            delete task.nextRetryAt;
            delete task.cooldownMs;
            return task;
        } catch (_) {
            return null;
        }
    }

    function clearExportTask() {
        try { localStorage.removeItem(EXPORT_TASK_KEY); } catch (_) {}
    }

    // --- Conversation metadata 列表缓存 (localStorage，按 mode+workspace 区分) ---
    // 打开选择导出窗口时立即用缓存显示；只有点「刷新列表」才重新走网络分页
    const CONVLIST_CACHE_PREFIX = 'chatgpt_exporter_convlist_';
    // 列表缓存 schema：v4 = workspace/location 双维度模型 + 项目索引原子性（catalogComplete / indexed）。旧版本缓存一律作废。
    const CONVLIST_SCHEMA_VERSION = 4;
    const convListCacheKey = (mode, workspaceId) => `${CONVLIST_CACHE_PREFIX}${mode || 'personal'}_${workspaceId || 'default'}`;

    function loadConvListCache(mode, workspaceId) {
        try {
            const raw = localStorage.getItem(convListCacheKey(mode, workspaceId));
            if (!raw) return null;
            const data = JSON.parse(raw);
            if (data?.schemaVersion !== CONVLIST_SCHEMA_VERSION) return null; // 旧 schema（含错误分类）直接作废
            if (!Array.isArray(data?.list) || data.list.length === 0) return null;
            return data;
        } catch (_) {
            return null;
        }
    }

    function saveConvListCache(mode, workspaceId, list, projects = null, meta = {}) {
        try {
            localStorage.setItem(convListCacheKey(mode, workspaceId), JSON.stringify({
                schemaVersion: CONVLIST_SCHEMA_VERSION,
                savedAt: new Date().toISOString(),
                // 原子性：只有完整 catalog 分页结束后 catalogComplete 才为 true；
                // 项目索引中途失败时对应项目 indexed=false，下次打开继续缺失项目，
                // 不把部分结果当成完整结果
                catalogComplete: Boolean(meta.catalogComplete),
                projects: Array.isArray(projects) ? projects.map(p => ({ id: p.id, title: p.title, indexed: Boolean(p.indexed) })) : [],
                list: list.map(e => ({
                    id: e.id,
                    title: e.title,
                    create_time: e.create_time,
                    update_time: e.update_time,
                    is_archived: e.is_archived,
                    workspace: e.workspace?.type === 'team'
                        ? { type: 'team', id: e.workspace.id || null, name: e.workspace.name || null }
                        : { type: 'personal', id: e.workspace?.id || null, name: null },
                    location: e.location?.type === 'project'
                        ? { type: 'project', projectId: e.location.projectId || null, projectName: e.location.projectName || null }
                        : { type: 'chat', projectId: null, projectName: null },
                    // 导出路径兼容字段（projectTitle/accountId 供已验证的导出核心使用）
                    projectId: e.projectId || null,
                    projectTitle: e.projectTitle || null,
                    teamId: e.teamId || null,
                    teamName: e.teamName || null,
                    accountId: e.accountId || null
                }))
            }));
        } catch (e) {
            console.warn('[ChatGPT Exporter] 保存列表缓存失败:', e);
        }
    }

    function createExportTask({ mode, workspaceId, includeAttachments, batchSize, entries }) {
        return {
            selection_id: `sel_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
            created_at: new Date().toISOString(),
            mode: mode || 'personal',
            workspaceId: workspaceId || null,
            includeAttachments: Boolean(includeAttachments),
            batchSize: Math.max(1, Number(batchSize) || 50),
            nextPart: 1,
            lastStop: null,
            status: 'idle',
            conversations: entries.map(e => ({
                id: e.id,
                title: e.title || 'Untitled Conversation',
                projectTitle: e.projectTitle || null,
                accountId: e.accountId || null, // 团队聊天需要带各自的 ChatGPT-Account-Id；个人/项目为 null
                update_time: e.update_time || 0
            })),
            exportedIds: [],
            failed: [],
            completedParts: []
        };
    }

    // Selected - Exported - Failed = Pending
    function getTaskProgress(task) {
        const exportedSet = new Set(task.exportedIds);
        const failedIds = new Set(task.failed.map(f => f.id));
        const pending = task.conversations.filter(c => !exportedSet.has(c.id) && !failedIds.has(c.id));
        return {
            selected: task.conversations.length,
            exported: exportedSet.size,
            pending,
            failed: task.failed
        };
    }

    function verifyExportTask(task) {
        const seen = new Set();
        let duplicate = 0;
        task.exportedIds.forEach(id => {
            if (seen.has(id)) duplicate++;
            else seen.add(id);
        });
        const failedIds = new Set(task.failed.map(f => f.id));
        const missing = task.conversations.filter(c => !seen.has(c.id) && !failedIds.has(c.id));
        return {
            selected: task.conversations.length,
            exported: seen.size,
            pending: missing.length,
            failed: task.failed.length,
            duplicate,
            missing,
            complete: missing.length === 0 && task.failed.length === 0 && duplicate === 0
        };
    }

    // --- 分批导出任务 ---
    // Batch size = 每个 ZIP 的成功 conversation 数量；partBuffer 凑满才生成 ZIP。
    // 429 永远不是 failed：停止本次请求循环，任务归 paused，当前 Part 进度保留，
    // 由用户稍后点「继续导出」手动恢复。无自动 cooldown / probe / 定时恢复。

    // 填充当前 Part：缓存命中直接计入，缺失的顺序请求；凑满 / Selection 完成时 flush 成 ZIP
    async function fillCurrentPart(task, progressCb = null) {
        const setStatus = (text) => { progressCb && progressCb(text); };
        const exportedSet = new Set(task.exportedIds);
        const failedIds = new Set(task.failed.map(f => f.id));
        // 每条聊天在原选择列表中的真实序号（全局进度显示用，与 Exported 数量无关）
        const indexById = new Map(task.conversations.map((c, i) => [c.id, i + 1]));
        const pending = task.conversations.filter(c => !exportedSet.has(c.id) && !failedIds.has(c.id));
        let stoppedReason = null;
        const failedThisRun = [];

        // 把当前 partBuffer 生成 ZIP（数据全部来自 IndexedDB 缓存，不发 detail 请求）
        const flushPart = async () => {
            if (task.partBuffer.length === 0) return;
            const part = task.nextPart;
            const ids = task.partBuffer.slice();
            setStatus(`📦 生成第 ${part} 批 ZIP (${ids.length} 条)…`);
            const entriesById = new Map(task.conversations.map(c => [c.id, c]));
            const attachmentReport = task.includeAttachments ? {
                exporter_version: ATTACHMENT_EXPORT_VERSION,
                generated_at: new Date().toISOString(),
                detected: 0,
                downloaded: 0,
                failed: 0,
                conversations: []
            } : null;
            const zip = new JSZip();
            const usedIds = [];
            const missedIds = [];
            for (const id of ids) {
                const cached = await cacheGetConversation(id);
                if (!cached?.convData) {
                    // 缓存异常丢失：退回 pending，下次重新获取，不丢数据
                    task.exportedIds = task.exportedIds.filter(x => x !== id);
                    exportedSet.delete(id);
                    missedIds.push(id);
                    continue;
                }
                const entry = entriesById.get(id) || { id };
                const target = entry.projectTitle
                    ? zip.folder(sanitizeFilename(entry.projectTitle))
                    : zip;
                await addConversationToZip(target, cached.convData, entry.accountId || task.workspaceId, attachmentReport);
                usedIds.push(id);
            }
            task.partBuffer = task.partBuffer.filter(id => !usedIds.includes(id) && !missedIds.includes(id));
            if (usedIds.length === 0) {
                saveExportTask(task);
                return;
            }
            const manifest = {
                selection_id: task.selection_id,
                part,
                planned_count: ids.length,
                exported_count: usedIds.length,
                conversation_ids: usedIds
            };
            if (stoppedReason) manifest.stopped_reason = stoppedReason;
            zip.file('batch-manifest.json', JSON.stringify(manifest, null, 2));
            if (attachmentReport) {
                zip.file('attachment-export-report.json', JSON.stringify(attachmentReport, null, 2));
            }
            if (failedThisRun.length > 0) {
                zip.file('failed-export-report.json', JSON.stringify({
                    exporter_version: ATTACHMENT_EXPORT_VERSION,
                    generated_at: new Date().toISOString(),
                    failures: failedThisRun
                }, null, 2));
            }
            const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
            downloadFile(blob, `export_part_${String(part).padStart(3, '0')}.zip`);
            task.nextPart = part + 1;
            task.completedParts.push({ part, count: usedIds.length }); // 记录每包实际条数，完成态展示读取此处
            saveExportTask(task);
        };

        // 第一阶段：缓存命中直接计入当前 Part，不发请求
            const need = Math.max(0, task.batchSize - task.partBuffer.length);
            const toFill = pending.slice(0, need);
            const bufferedNow = new Set(task.partBuffer);
            for (const entry of toFill) {
                if (task.partBuffer.length >= task.batchSize) break;
                const cached = await cacheGetConversation(entry.id);
                if (isCacheFresh(cached, entry)) {
                    task.partBuffer.push(entry.id);
                    bufferedNow.add(entry.id);
                    if (!exportedSet.has(entry.id)) {
                        exportedSet.add(entry.id);
                        task.exportedIds.push(entry.id);
                    }
                    // 缓存命中同样更新全局进度显示
                    setStatus(`正在处理第 ${indexById.get(entry.id) || '?'}/${task.conversations.length} 条：${entry.title || '对话'}`);
                }
            }
            if (bufferedNow.size > 0) saveExportTask(task);

            // 第二阶段：顺序请求本 Part 剩余额度；429 / 网络中断立即停，永久错误记 failed 后继续
            const missing = toFill.filter(e => !bufferedNow.has(e.id));
            if (missing.length > 0 && task.partBuffer.length < task.batchSize) {
                if (!await ensureAccessToken()) {
                    return { stoppedReason: 'no_token', selectionDone: false };
                }
                for (const entry of missing) {
                    if (task.partBuffer.length >= task.batchSize) break;
                    // 用户点了「暂停」：立即停下，进度已逐条持久化
                    const latest = loadExportTask();
                    if (!latest || latest.status !== 'running') {
                        return { stoppedReason: 'paused', selectionDone: false };
                    }
                    task.batchSize = latest.batchSize; // 允许运行中调整 Batch size
                    const label = entry.title || '对话';
                    // 全局位置 = 该聊天在原选择列表中的真实序号；Part 编号/收集进度只在面板显示一次，这里不再重复
                    setStatus(`正在处理第 ${indexById.get(entry.id) || '?'}/${task.conversations.length} 条：${label}`);
                    try {
                        const convData = await getConversation(entry.id, entry.accountId || task.workspaceId);
                        await cachePutConversation(entry, convData);
                        task.partBuffer.push(entry.id);
                        if (!exportedSet.has(entry.id)) {
                            exportedSet.add(entry.id);
                            task.exportedIds.push(entry.id);
                        }
                        saveExportTask(task);
                    } catch (err) {
                        if (err?.status === 429 || !err?.status) {
                            // 429 或网络暂时断开：不算 failed。停止本次循环，当前 Part 进度保留，不生成 ZIP
                            stoppedReason = err?.status === 429 ? 'rate_limit_429' : 'network_error';
                            console.warn(`[ChatGPT Exporter] Part ${task.nextPart} 在 conv ${entry.id} 处暂停 (${stoppedReason})，当前 Part 已累计 ${task.partBuffer.length}/${task.batchSize}`);
                            break;
                        }
                        // 明确的永久问题（404 / 权限 / 其他非 429）：记 failed，继续下一条
                        const failure = {
                            conversation_id: entry.id,
                            title: entry.title,
                            project: entry.projectTitle,
                            status: err.status,
                            error: err.message,
                            pending: false
                        };
                        task.failed.push({
                            id: entry.id,
                            title: entry.title,
                            project: entry.projectTitle,
                            status: err.status,
                            error: err.message
                        });
                        failedThisRun.push(failure);
                        saveExportTask(task);
                    }
                    await sleep(conversationDetailJitter());
                }
            }

            task.lastStop = (stoppedReason === 'rate_limit_429' || stoppedReason === 'network_error') ? stoppedReason : null;

            // 第三阶段：凑满 batchSize 才生成 ZIP；或 Selection 全部完成时把余额作为最后一个 ZIP
            const finalFailedIds = new Set(task.failed.map(f => f.id));
            const selectionDone = task.conversations.every(c => exportedSet.has(c.id) || finalFailedIds.has(c.id));
            if (task.partBuffer.length >= task.batchSize || (selectionDone && task.partBuffer.length > 0)) {
                await flushPart();
            }
            saveExportTask(task);
        return { stoppedReason, selectionDone };
    }

    // 手动分批导出：只由「开始/继续导出」按钮触发；single-flight。
    // 429 / 网络中断：任务归 paused 并停止，无自动 cooldown / probe / 恢复。
    let exportTaskRunning = false;
    async function runExportTaskOnce(progressCb = null, onStateChange = null) {
        if (exportTaskRunning) return;
        exportTaskRunning = true;
        const notifyState = () => { onStateChange && onStateChange(); };
        try {
            for (;;) {
                const task = loadExportTask();
                if (!task || task.status !== 'running') break;

                const r = await fillCurrentPart(task, progressCb);

                if (r.stoppedReason === 'paused' || r.stoppedReason === 'no_token') {
                    const cur = loadExportTask();
                    if (cur && cur.status === 'running') {
                        cur.status = 'paused';
                        saveExportTask(cur);
                    }
                    notifyState();
                    break;
                }

                if (r.stoppedReason === 'rate_limit_429' || r.stoppedReason === 'network_error') {
                    // 429：只停，不崩、不丢 Pending；用户稍后点「继续导出」手动恢复
                    const cur = loadExportTask();
                    if (cur) {
                        cur.status = 'paused';
                        saveExportTask(cur);
                    }
                    console.warn(`[ChatGPT Exporter] ${r.stoppedReason}，已暂停。当前 Part 进度已保留，可稍后点「继续导出」恢复。`);
                    notifyState();
                    break;
                }

                if (r.selectionDone) {
                    const cur = loadExportTask();
                    if (cur) {
                        cur.status = 'complete';
                        cur.lastStop = null;
                        saveExportTask(cur);
                    }
                    notifyState();
                    break;
                }
                // 当前 Part 已 flush，继续下一 Part；刷新 UI（render 只读状态）
                notifyState();
            }
        } finally {
            exportTaskRunning = false;
            notifyState();
        }
    }

    // --- 导出任务状态面板 ---
    function showExportTaskDialog() {
        const task = loadExportTask();
        if (!task) {
            alert('当前没有导出任务。');
            return;
        }
        // 稳定优先：打开面板绝不自动启动网络调度。
        // 页面刷新/崩溃残留的 running 一律归为 paused，等用户手动点「继续导出」。
        // （若本页面确实正在跑导出，说明任务是本会话正在跑的，不打断。）
        if (!exportTaskRunning && task.status === 'running') {
            task.status = 'paused';
            saveExportTask(task);
        }
        const existing = document.getElementById('export-dialog-overlay');
        if (existing) existing.remove();

        const overlay = document.createElement('div');
        overlay.id = 'export-dialog-overlay';
        Object.assign(overlay.style, {
            position: 'fixed', top: '0', left: '0', width: '100%', height: '100%',
            backgroundColor: 'rgba(0, 0, 0, 0.5)', zIndex: '99998',
            display: 'flex', alignItems: 'center', justifyContent: 'center'
        });

        const dialog = document.createElement('div');
        dialog.id = 'export-dialog';
        Object.assign(dialog.style, {
            background: '#fff', padding: '24px', borderRadius: '12px',
            boxShadow: '0 5px 15px rgba(0,0,0,.3)', width: '520px',
            fontFamily: 'sans-serif', color: '#333', boxSizing: 'border-box'
        });

        const closeDialog = () => {
            if (document.body.contains(overlay)) document.body.removeChild(overlay);
        };

        const progressToStatusLine = (text) => {
            const el = document.getElementById('task-status-line');
            if (el) el.textContent = text;
        };
        const statusLabels = {
            idle: 'Idle（未开始）',
            running: 'Running',
            paused: 'Paused / Waiting for user',
            complete: 'Complete'
        };

        const render = () => {
            const current = loadExportTask();
            if (!current) { closeDialog(); return; }
            const prog = getTaskProgress(current);
            const partBuffered = Array.isArray(current.partBuffer) ? current.partBuffer.length : 0;
            // 当前 ZIP 目标数：最后一个 Part 允许不足 batchSize（如 220 条时 Part 5 目标为 20）
            const currentPartTarget = Math.max(0, Math.min(
                current.batchSize,
                prog.selected - (current.nextPart - 1) * current.batchSize
            ));
            const isComplete = current.status === 'complete';
            const zipCount = Math.max(0, current.nextPart - 1); // nextPart 在每次 flush 后 +1
            const statusLabel = statusLabels[current.status] || current.status;
            const statusColor = isComplete ? '#10a37f'
                : current.status === 'running' ? '#1d4ed8' : '#333';
            dialog.innerHTML = `
                <h2 style="margin-top:0; margin-bottom: 12px; font-size: 18px;">分批导出任务</h2>
                <div style="margin-bottom: 10px; color: #666; font-size: 12px;">Selection ID：<code>${current.selection_id}</code></div>
                <div id="task-counts" style="margin-bottom: 6px; font-size: 14px; line-height: 1.8;">
                    ${isComplete ? `
                        <div style="font-size: 16px; font-weight: bold; color: #10a37f; margin-bottom: 4px;">导出完成</div>
                        已选择：<strong>${prog.selected}</strong><br>
                        已完成：<strong style="color:#10a37f;">${prog.exported}</strong><br>
                        待处理：<strong style="color:#b45309;">${prog.pending.length}</strong><br>
                        失败：<strong style="color:${prog.failed.length ? '#dc2626' : '#333'};">${prog.failed.length}</strong><br>
                        已生成：<strong>${zipCount} 个 ZIP</strong>
                        ${Array.isArray(current.completedParts) && current.completedParts.length > 0
                            ? `<div style="margin-top: 6px; font-size: 13px; line-height: 1.6; color: #333;">`
                                + current.completedParts.map(p => `Part ${p.part} · ${p.count} 条`).join('<br>')
                                + `</div>`
                            : ''}
                    ` : `
                        已选择：<strong>${prog.selected}</strong><br>
                        已完成：<strong style="color:#10a37f;">${prog.exported}</strong><br>
                        待处理：<strong style="color:#b45309;">${prog.pending.length}</strong><br>
                        失败：<strong style="color:${prog.failed.length ? '#dc2626' : '#333'};">${prog.failed.length}</strong><br>
                        当前 ZIP：Part <strong>${current.nextPart}</strong>　已收集：<strong>${partBuffered}/${currentPartTarget}</strong>（凑满才生成 ZIP）
                    `}
                </div>
                ${isComplete ? '' : `
                    <div style="margin-bottom: 12px; font-size: 13px;">
                        当前状态：<strong id="task-run-state" style="color:${statusColor};">${statusLabel}</strong>
                    </div>
                    <div style="margin-bottom: 12px; font-size: 13px; display: flex; align-items: center; gap: 8px;">
                        每个 ZIP 最多：
                        <input id="task-batch-size" type="number" min="1" value="${current.batchSize}"
                            style="width: 72px; padding: 6px; border-radius: 6px; border: 1px solid #ccc;">
                    </div>
                `}
                <div id="task-status-line" style="margin-bottom: 10px; font-size: 12px; color: #666; min-height: 16px;"></div>
                <div id="task-verify-result" style="margin-bottom: 10px; font-size: 12px; color: #333;"></div>
                <div style="display: flex; flex-wrap: wrap; gap: 8px;">
                    <button id="task-toggle-btn" style="padding: 8px 12px; border: none; border-radius: 6px; background: #10a37f; color: #fff; cursor: pointer; font-weight: bold;"></button>
                    <button id="task-verify-btn" style="padding: 8px 12px; border: 1px solid #ccc; border-radius: 6px; background: #fff; cursor: pointer;">Verify Export</button>
                    <button id="task-manifest-btn" style="padding: 8px 12px; border: 1px solid #ccc; border-radius: 6px; background: #fff; cursor: pointer;">Download Selection Manifest</button>
                    <button id="task-clear-btn" style="padding: 8px 12px; border: 1px solid #fca5a5; border-radius: 6px; background: #fff; color: #dc2626; cursor: pointer;">清除当前导出任务</button>
                    <button id="task-close-btn" style="padding: 8px 12px; border: 1px solid #ccc; border-radius: 6px; background: #fff; cursor: pointer;">关闭</button>
                </div>
            `;

            const verifyResult = dialog.querySelector('#task-verify-result');
            const toggleBtn = dialog.querySelector('#task-toggle-btn');
            const isActive = current.status === 'running';
            toggleBtn.textContent = current.status === 'complete'
                ? '✅ 已完成'
                : isActive
                    ? '⏸️ 暂停'
                    : (prog.exported > 0 || partBuffered > 0 ? '▶️ 继续导出' : '▶️ 开始导出');
            toggleBtn.disabled = current.status === 'complete';

            toggleBtn.onclick = () => {
                const t = loadExportTask();
                if (!t) return;
                if (t.status === 'running') {
                    t.status = 'paused';
                    saveExportTask(t);
                    progressToStatusLine('已暂停。已取得的进度全部保留，点「继续导出」即可恢复。');
                    render();
                } else if (t.status !== 'complete') {
                    t.status = 'running';
                    saveExportTask(t);
                    render();
                    runExportTaskOnce(progressToStatusLine, () => {
                        if (document.body.contains(overlay)) render();
                    });
                }
            };

            const batchSizeInput = dialog.querySelector('#task-batch-size'); // 完成态不渲染该输入框
            if (batchSizeInput) batchSizeInput.onchange = (e) => {
                const t = loadExportTask();
                if (!t) return;
                t.batchSize = Math.max(1, Number(e.target.value) || 50);
                saveExportTask(t);
            };

            dialog.querySelector('#task-verify-btn').onclick = () => {
                const t = loadExportTask();
                if (!t) return;
                const v = verifyExportTask(t);
                verifyResult.innerHTML = '';
                const summary = document.createElement('div');
                summary.style.lineHeight = '1.8';
                summary.innerHTML = `Selected: <strong>${v.selected}</strong>　Exported: <strong>${v.exported}</strong>　Pending: <strong>${v.pending}</strong>　Failed: <strong>${v.failed}</strong>　Duplicate: <strong>${v.duplicate}</strong>`;
                verifyResult.appendChild(summary);
                const verdict = document.createElement('div');
                if (v.complete) {
                    verdict.textContent = '✅ Export complete';
                    verdict.style.color = '#10a37f';
                    verdict.style.fontWeight = 'bold';
                } else {
                    verdict.textContent = `未完成：${v.missing.length} 条仍在 Pending。点「继续导出」即可，无需重新选择。`;
                    verdict.style.color = '#b45309';
                }
                verifyResult.appendChild(verdict);
                if (v.missing.length > 0) {
                    const list = document.createElement('div');
                    Object.assign(list.style, {
                        maxHeight: '160px', overflow: 'auto', marginTop: '6px',
                        border: '1px solid #e5e7eb', borderRadius: '6px', padding: '6px 8px'
                    });
                    v.missing.forEach(c => {
                        const row = document.createElement('div');
                        row.style.fontSize = '11px';
                        row.style.color = '#666';
                        row.textContent = `${c.id} ｜ ${c.title || 'Untitled Conversation'}${c.projectTitle ? ` ｜ 项目: ${c.projectTitle}` : ''}`;
                        list.appendChild(row);
                    });
                    verifyResult.appendChild(list);
                }
            };

            dialog.querySelector('#task-manifest-btn').onclick = () => {
                const t = loadExportTask();
                if (!t) return;
                const manifest = {
                    selection_id: t.selection_id,
                    created_at: t.created_at,
                    total: t.conversations.length,
                    conversations: t.conversations.map(c => ({
                        id: c.id,
                        title: c.title,
                        projectTitle: c.projectTitle,
                        update_time: c.update_time
                    }))
                };
                downloadFile(new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' }), 'selection_manifest.json');
            };

            dialog.querySelector('#task-clear-btn').onclick = () => {
                if (!confirm('确定清除当前导出任务？已生成的 ZIP 不受影响，但进度记录将丢失。')) return;
                clearExportTask();
                closeDialog();
            };

            dialog.querySelector('#task-close-btn').onclick = () => closeDialog();
        };

        render();
        overlay.appendChild(dialog);
        document.body.appendChild(overlay);
        // 关闭面板不影响任务进度（逐条持久化）；打开面板也绝不自动发网络请求
        overlay.onclick = (e) => { if (e.target === overlay) closeDialog(); };
    }

    // --- Conversation Detail 导出队列：缓存优先 + 顺序请求 + 429 即停 ---
    async function runDetailFetchQueue(entries, workspaceId, progressCb = null) {
        const data = new Map();  // id -> convData（缓存命中 + 新获取）
        const failed = [];       // { entry, err } 非 429 失败
        const pending = [];      // 因持续 429 未完成的条目

        const missing = [];
        let cachedCount = 0;
        for (const entry of entries) {
            const cached = await cacheGetConversation(entry.id);
            if (isCacheFresh(cached, entry)) {
                data.set(entry.id, cached.convData);
                cachedCount++;
            } else {
                missing.push(entry);
            }
        }

        for (let i = 0; i < missing.length; i++) {
            const entry = missing[i];
            progressCb && progressCb({ type: 'fetch', index: i, total: missing.length, cachedCount, entry });
            try {
                const convData = await getConversation(entry.id, workspaceId);
                data.set(entry.id, convData);
                await cachePutConversation(entry, convData);
            } catch (err) {
                if (err?.status === 429) {
                    // 429：立即停止本次请求循环；当前及后续条目保持 pending，可稍后手动重试
                    pending.push(entry, ...missing.slice(i + 1));
                    progressCb && progressCb({ type: 'paused', index: i, total: missing.length, cachedCount });
                    console.warn(`[ChatGPT Exporter] 队列遇到 429，停止本次导出；剩余 ${missing.length - i} 条保持 pending`);
                    break;
                }
                failed.push({ entry, err });
            }
            await sleep(conversationDetailJitter());
        }
        return { data, failed, pending, cachedCount };
    }

    // --- 搜索辅助：一次性索引 / 查询解析 / 相关度 ---
    const normalizeSearchText = (s) => (s || '').normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');

    function buildSearchIndex(list) {
        list.forEach(item => {
            if (item._searchText) return;
            item._normalizedTitle = normalizeSearchText(item.title);
            item._normalizedProject = normalizeSearchText(item.projectTitle);
            item._searchText = `${item._normalizedTitle} ${item._normalizedProject} ${(item.id || '').toLowerCase()}`.trim();
        });
    }

    // 支持：AND（空格分隔）、-排除词、project:xxx、title:xxx
    function parseSearchQuery(raw) {
        const q = { and: [], not: [], title: [], project: [], rankTerm: '' };
        const normalized = normalizeSearchText(raw);
        if (!normalized) return q;
        normalized.split(' ').forEach(token => {
            let t = token;
            let neg = false;
            if (t.startsWith('-') && t.length > 1) { neg = true; t = t.slice(1); }
            if (t.startsWith('project:') && t.length > 8) {
                (neg ? q.not : q.project).push(t.slice(8));
            } else if (t.startsWith('title:') && t.length > 6) {
                (neg ? q.not : q.title).push(t.slice(6));
            } else if (neg) {
                q.not.push(t);
            } else {
                q.and.push(t);
            }
        });
        q.rankTerm = [...q.title, ...q.and, ...q.project].join(' ');
        return q;
    }

    function matchesSearchQuery(item, q) {
        for (const t of q.not) { if (item._searchText.includes(t)) return false; }
        for (const t of q.and) { if (!item._searchText.includes(t)) return false; }
        for (const t of q.title) { if (!item._normalizedTitle.includes(t)) return false; }
        for (const t of q.project) { if (!item._normalizedProject.includes(t)) return false; }
        return true;
    }

    function searchRelevanceRank(item, term) {
        if (!term) return 0;
        const id = (item.id || '').toLowerCase();
        if (item._normalizedTitle === term) return 5;
        if (item._normalizedTitle.startsWith(term)) return 4;
        if (item._normalizedTitle.includes(term)) return 3;
        if (item._normalizedProject.includes(term)) return 2;
        if (id.includes(term)) return 1;
        return 0;
    }

    // --- UI 相关函数 ---
    // (UI部分无变动，此处省略以保持简洁)
    /**
     * [新增] 全面检测函数，返回所有找到的ID
     * @returns {string[]} - 返回包含所有唯一Workspace ID的数组
     */
    function detectAllWorkspaceIds() {
        const foundIds = new Set(capturedWorkspaceIds); // 从网络拦截的结果开始

        // 扫描 __NEXT_DATA__
        try {
            const data = JSON.parse(document.getElementById('__NEXT_DATA__').textContent);
            // 遍历所有账户信息
            const accounts = data?.props?.pageProps?.user?.accounts;
            if (accounts) {
                Object.values(accounts).forEach(acc => {
                    if (acc?.account?.id) {
                        foundIds.add(acc.account.id);
                    }
                });
            }
        } catch (e) {}

        // 扫描 localStorage
        try {
            for (let i = 0; i < localStorage.length; i++) {
                const key = localStorage.key(i);
                if (key && (key.includes('account') || key.includes('workspace'))) {
                    const value = localStorage.getItem(key);
                    if (value && /^[a-z0-9]{2,}-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value.replace(/"/g, ''))) {
                         const extractedId = value.match(/ws-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/i);
                         if(extractedId) foundIds.add(extractedId[0]);
                    } else if (value && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value.replace(/"/g, ''))) {
                         foundIds.add(value.replace(/"/g, ''));
                    }
                }
            }
        } catch(e) {}

        const ids = Array.from(foundIds);
        if (!workspaceIdsLogged && ids.length > 0) {
            workspaceIdsLogged = true;
            console.log('🔍 检测到 Workspace IDs:', ids);
        }
        return ids;
    }

    // 团队空间检测：必须正向确认。只接受 __NEXT_DATA__ 账户信息中
    // 带有明确 id 且 structure 非 personal 的账号；检测不到结构信息时返回空数组，
    // 不再回退到「猜测的 Workspace ID」（那会把个人 account id 误判为团队）。
    function detectTeamWorkspaces() {
        const teams = new Map(); // id -> name|null
        try {
            const data = JSON.parse(document.getElementById('__NEXT_DATA__').textContent);
            const accounts = data?.props?.pageProps?.user?.accounts;
            if (accounts) {
                Object.values(accounts).forEach(acc => {
                    const a = acc?.account;
                    if (!a?.id) return;
                    const structure = a.structure || acc?.structure || '';
                    // structure 缺失或为 personal 一律跳过；只接受明确的非 personal 工作区
                    if (structure && structure !== 'personal') {
                        teams.set(a.id, a.name || null);
                    }
                });
            }
        } catch (_) {}
        const result = Array.from(teams, ([id, name]) => ({ id, name })); // 名称允许为空（有真实 ID 即可），显示层兜底为「团队」
        console.info('[Classification] detected teams:', result.length
            ? result.map(t => `${t.name || '(unnamed)'}(${t.id})`)
            : '(none)');
        return result;
    }

    // --- 项目权威目录（picker 专用；导出核心仍使用 getProjectSpaces/collectIds，未改动） ---
    // 项目发现的唯一可信来源：GET /backend-api/gizmos/snorlax/sidebar 全量 cursor 分页。
    // 不依赖 Network 历史 / localStorage / 近期访问记录 / 页面 DOM / 已知 ID 缓存；
    // 新用户第一次打开选择器即主动读取全部可访问项目。
    async function fetchProjectCatalog() {
        if (!await ensureAccessToken()) {
            throw new Error('无法获取 Access Token，请刷新页面或打开任意一个对话后再试。');
        }
        const deviceId = getOaiDeviceId();
        if (!deviceId) {
            throw new Error('无法获取 oai-device-id，请确保已登录并刷新页面。');
        }
        const headers = {
            'Authorization': `Bearer ${accessToken}`,
            'oai-device-id': deviceId
        };
        const accountId = resolveWorkspaceId(null);
        if (accountId) { headers['ChatGPT-Account-Id'] = accountId; }

        // 兼容多种真实响应结构：item.gizmo.gizmo / item.gizmo / item.project / item
        const parseCatalogItem = (item) => {
            const node = item?.gizmo?.gizmo || item?.gizmo || item?.project || item;
            const id = node?.id || item?.id || null;
            if (!id || typeof id !== 'string') return null; // 无真实 ID：丢弃并警告，不创建占位项目
            const name = node?.display?.name || node?.name || item?.display?.name || item?.name || item?.title || null;
            return { id, title: name || '(未命名项目)' };
        };

        console.info('[Projects] catalog request start');
        const catalog = new Map(); // project id -> {id, title}，同 id 去重
        let cursor = null;
        let prevCursor = null;
        let page = 0;
        do {
            page++;
            if (page > MAX_LIST_PAGES) {
                console.warn(`[Projects] catalog 分页超过 ${MAX_LIST_PAGES} 页，强制停止`);
                break;
            }
            if (cursor !== null && cursor === prevCursor) {
                console.warn(`[Projects] catalog cursor 未前进 (${cursor})，停止分页`);
                break;
            }
            prevCursor = cursor;
            const query = new URLSearchParams();
            query.set('limit', String(PROJECT_SIDEBAR_LIMIT));
            // owned_only=false：包含共享/其他可访问项目；owned_only=true 会把它们排除在目录外
            query.set('owned_only', 'false');
            query.set('conversations_per_gizmo', '0'); // 只取目录，不要聊天预览
            if (cursor) query.set('cursor', cursor);
            const url = `/backend-api/gizmos/snorlax/sidebar?${query.toString()}`;
            console.info(`[Projects] request url=${url}`);
            const r = await listFetch(url, { headers });
            console.info(`[Projects] HTTP status=${r.status}`);
            if (!r.ok) {
                const e = new Error(`项目加载失败：项目目录请求返回 HTTP ${r.status}`);
                e.status = r.status;
                throw e;
            }
            const data = await r.json();
            if (page === 1) console.info(`[Projects] response keys=${Object.keys(data || {}).join(',') || '(empty)'}`);
            const pageCount = Array.isArray(data.items) ? data.items.length : 0;
            data.items?.forEach(item => {
                const p = parseCatalogItem(item);
                if (p) catalog.set(p.id, p);
                else console.warn(`[Projects] 丢弃无真实 ID 的目录条目，keys=${Object.keys(item || {}).join(',')}`);
            });
            console.info(`[Projects] catalog page=${page} count=${pageCount} nextCursor=${data.cursor || '(none)'}`);
            cursor = data.cursor || null;
            if (cursor) await sleep(listPageJitter());
        } while (cursor);

        const result = Array.from(catalog.values());
        console.info(`[Projects] catalog complete count=${result.length}`);
        result.forEach(p => console.info(`[Projects] project id=${p.id} name=${p.title}`));
        return result;
    }

    // 单个真实项目的聊天目录（仅 metadata，不取 conversation detail），全量 cursor 分页。
    // 返回的 conversation ID 是「该聊天属于该项目」的最终权威证据。
    async function fetchProjectConversations(project) {
        const deviceId = getOaiDeviceId();
        if (!deviceId) {
            throw new Error('无法获取 oai-device-id，请确保已登录并刷新页面。');
        }
        const headers = {
            'Authorization': `Bearer ${accessToken}`,
            'oai-device-id': deviceId
        };
        const accountId = resolveWorkspaceId(null);
        if (accountId) { headers['ChatGPT-Account-Id'] = accountId; }

        console.info(`[Projects] conversations start project=${project.title} id=${project.id}`);
        const entries = new Map();
        let cursor = '0';
        let prevCursor = null;
        let page = 0;
        do {
            page++;
            if (page > MAX_LIST_PAGES) {
                console.warn(`[Projects] 项目「${project.title}」分页超过 ${MAX_LIST_PAGES} 页，强制停止`);
                break;
            }
            if (prevCursor !== null && cursor === prevCursor) {
                console.warn(`[Projects] 项目「${project.title}」cursor 未前进 (${cursor})，停止分页`);
                break;
            }
            prevCursor = cursor;
            const r = await listFetch(`/backend-api/gizmos/${project.id}/conversations?cursor=${cursor}`, { headers });
            if (!r.ok) {
                const e = new Error(`项目「${project.title}」聊天目录请求失败 (HTTP ${r.status})`);
                e.status = r.status;
                throw e;
            }
            const j = await r.json();
            const pageCount = Array.isArray(j.items) ? j.items.length : 0;
            console.info(`[Projects] conversations page project=${project.title} count=${pageCount}`);
            const before = entries.size;
            j.items?.forEach(item => upsertConversationEntry(entries, item, {
                projectId: project.id,
                projectTitle: project.title
            }));
            if (entries.size === before && pageCount > 0) {
                console.warn(`[Projects] 项目「${project.title}」第 ${page} 页无新增 ID，停止分页`);
                break;
            }
            cursor = j.cursor;
            if (cursor) await sleep(listPageJitter());
        } while (cursor);
        console.info(`[Projects] conversations complete project=${project.title} total=${entries.size}`);
        return Array.from(entries.values());
    }

    // --- 统一聊天列表加载器：个人聊天 + 项目 + 团队 合并为按 conversation id 去重的数据集 ---
    // 数据模型为两个独立维度，不再使用互斥的 spaceType 单字段：
    //   workspace: { type: 'personal' | 'team', id, name }            —— 工作区（个人账号 / 验证过的真实团队）
    //   location: { type: 'chat' | 'project', projectId, projectName } —— 内容归属（普通聊天 / 真实项目）
    // location=project 的唯一证据：conversation ID 出现在真实项目的 conversations 端点。
    // gizmo_id / project_id 字符串、聊天标题、近期访问记录一律不作项目证据（gizmo_id 可能是自定义 GPT）。
    // 合并规则：project 覆盖 chat（不可逆）；验证过的 team workspace 覆盖 personal（不可逆）；两维度互不影响。
    // 团队来源需通过「与个人集合重复度」校验：高度重复说明该 teamId 其实是个人账号，整批拒绝。
    function createUnifiedListLoader({ teams = [], onStatus = null, onPartial = null, onProjectCatalog = null, onProjectStatus = null } = {}) {
        const map = new Map();
        const rawIds = { personal: new Set(), projects: new Set(), teams: new Set() }; // 分类核验用
        let projectCatalog = [];                  // 权威项目目录 [{id, title}]
        const projectConversationMap = new Map(); // conversationId -> {projectId, projectName, workspaceId}（最终权威证据）
        const projectIndexed = new Set();         // 已完成聊天索引的 projectId（缓存恢复时跳过）
        const personalAccountId = resolveWorkspaceId(null); // 个人 account id，仅作 workspace 记录，不作团队证据
        const t0 = performance.now();
        const sortedList = () => Array.from(map.values()).sort((a, b) => (b.update_time || 0) - (a.update_time || 0));
        const emitStatus = (key, status, info = {}) => { onStatus && onStatus(key, status, info); };
        const emitPartial = () => { onPartial && onPartial(sortedList()); };

        const wsPersonal = () => ({ type: 'personal', id: personalAccountId || null, name: null });
        const locChat = () => ({ type: 'chat', projectId: null, projectName: null });
        // 导出路径兼容字段：projectTitle / accountId 被已验证的导出核心读取，必须与双维度保持同步
        const flatOf = (ws, loc) => ({
            workspace: ws, location: loc,
            projectId: loc.projectId, projectTitle: loc.projectName,
            teamId: ws.type === 'team' ? ws.id : null,
            teamName: ws.type === 'team' ? ws.name : null,
            accountId: ws.type === 'team' ? ws.id : null
        });

        // 个人聊天目录来源：一律 workspace=personal + location=chat（含自定义 GPT / gizmo_id 聊天）
        const personalTags = () => flatOf(wsPersonal(), locChat());
        // 团队来源：只设置 workspace=验证过的团队；location 由项目权威映射独立决定
        const teamTags = (team) => () => flatOf({ type: 'team', id: team.id, name: team.name }, locChat());
        // 项目来源：只改写 location 维度（workspace 保持原值）
        const projectTags = (project) => () => ({
            workspace: null,
            location: { type: 'project', projectId: project.id, projectName: project.title },
            projectId: project.id, projectTitle: project.title
        });

        const addAll = (entries, tags) => {
            (entries || []).forEach(e => {
                if (!e?.id) return;
                const existing = map.get(e.id);
                const t = tags(e, existing);
                if (!existing) {
                    const ws = t.workspace || wsPersonal();
                    const loc = t.location || locChat();
                    map.set(e.id, Object.assign({}, e, flatOf(ws, loc)));
                    return;
                }
                // metadata 补齐（不影响分类）
                if (!existing.create_time && e.create_time) existing.create_time = e.create_time;
                existing.is_archived = existing.is_archived || e.is_archived;
                if ((e.update_time || 0) > (existing.update_time || 0)) existing.update_time = e.update_time;
                if (existing.title === 'Untitled Conversation' && e.title) existing.title = e.title;
                // 维度一 workspace：验证过的团队覆盖个人；个人不得覆盖团队
                if (t.workspace && t.workspace.type === 'team' && existing.workspace?.type !== 'team') {
                    Object.assign(existing, flatOf(t.workspace, existing.location || locChat()));
                }
                // 维度二 location：真实项目覆盖 chat；chat 不得覆盖 project
                if (t.location && t.location.type === 'project' && existing.location?.type !== 'project') {
                    existing.location = t.location;
                    existing.projectId = t.location.projectId;
                    existing.projectTitle = t.location.projectName;
                }
            });
        };

        // 单个真实项目的加载：成功即合并并触发渐进渲染；返回 'done' | 'error' | 'rate_limited'
        const loadOneProject = async (project) => {
            onProjectStatus && onProjectStatus(project.id, 'loading', { title: project.title });
            try {
                const convs = await fetchProjectConversations(project);
                convs.forEach(e => {
                    projectConversationMap.set(e.id, { projectId: project.id, projectName: project.title, workspaceId: personalAccountId || null });
                    rawIds.projects.add(e.id);
                });
                addAll(convs, projectTags(project));
                projectIndexed.add(project.id);
                onProjectStatus && onProjectStatus(project.id, 'done', { title: project.title, count: convs.length });
                emitPartial();
                return 'done';
            } catch (err) {
                const msg = err?.message || String(err);
                console.warn(`[Projects] conversations failed project=${project.title} status=${err?.status ?? 'n/a'} error=${msg}`);
                onProjectStatus && onProjectStatus(project.id, 'error', { title: project.title, error: msg });
                return err?.status === 429 ? 'rate_limited' : 'error';
            }
        };

        // 单个项目重试（picker 树内「重试」按钮）；只重跑该项目，不影响其他来源
        const loadProject = async (projectId) => {
            const project = projectCatalog.find(p => p.id === projectId);
            if (!project) return false;
            projectIndexed.delete(projectId); // 强制重跑
            return (await loadOneProject(project)) === 'done';
        };

        // 缓存恢复：把已缓存条目预填进合并表（v4 条目自带 workspace/location，不再重新分类）
        const seed = (entries) => {
            (entries || []).forEach(e => { if (e?.id && !map.has(e.id)) map.set(e.id, e); });
        };

        // 缓存恢复：注入已完整拉取的项目目录；indexedIds 中的项目不再重复请求
        const setCatalog = (catalog, indexedIds) => {
            projectCatalog = (catalog || []).map(p => ({ id: p.id, title: p.title }));
            projectIndexed.clear();
            (indexedIds || new Set()).forEach(id => projectIndexed.add(id));
            // 从缓存条目重建权威映射（核验/计数用）
            map.forEach(e => {
                if (e.location?.type === 'project' && e.location.projectId && projectIndexed.has(e.location.projectId)) {
                    projectConversationMap.set(e.id, { projectId: e.location.projectId, projectName: e.location.projectName || null });
                    rawIds.projects.add(e.id);
                }
            });
        };

        const SOURCES = {
            personal: {
                label: '聊天',
                logTag: 'personal',
                run: async () => {
                    const raw = await listConversations(null, 'personal');
                    console.info(`[Classification] personal raw count: ${raw.length}`);
                    raw.forEach(e => rawIds.personal.add(e.id));
                    addAll(raw, personalTags); // 全部初始化为 workspace=personal + location=chat
                }
            },
            projects: {
                label: '项目',
                logTag: 'projects',
                run: async (opts = {}) => {
                    // 1) 完整项目目录（唯一可信来源）；目录请求本身失败 → 整个来源标 error，可重试。
                    //    缓存恢复且目录已完整时复用注入的目录，只继续缺失项目的索引
                    if (!(opts.useExistingCatalog && projectCatalog.length > 0)) {
                        const catalog = await fetchProjectCatalog();
                        projectCatalog = catalog;
                        projectIndexed.clear();
                        onProjectCatalog && onProjectCatalog(catalog.map(p => ({ id: p.id, title: p.title })));
                    }
                    // 2) 逐个串行读取真实项目的聊天目录（低并发），完成一个更新一个；
                    //    单项目失败不影响其他项目；遇 429 暂停项目索引，已加载内容不受影响
                    let paused429 = false;
                    for (const p of projectCatalog) {
                        if (projectIndexed.has(p.id)) continue; // 已索引（含缓存恢复）：跳过
                        if (paused429) {
                            onProjectStatus && onProjectStatus(p.id, 'error', { title: p.title, error: '项目索引因 429 暂停，可单独重试' });
                            continue;
                        }
                        const r = await loadOneProject(p);
                        if (r === 'rate_limited') {
                            paused429 = true;
                            console.warn('[Projects] 遇到 429，暂停项目索引；已加载的聊天/项目不受影响，可稍后单独重试失败项目');
                        }
                    }
                    console.info(`[Classification] project raw count: ${projectConversationMap.size}`);
                }
            }
        };
        teams.forEach(team => {
            SOURCES[`team:${team.id}`] = {
                label: team.name || '团队',
                logTag: 'teams',
                run: async () => {
                    console.info(`[Classification] team request: teamId=${team.id} name=${team.name || '(unnamed)'}`);
                    const raw = await listConversations(team.id, `team:${team.name || team.id}`);
                    console.info(`[Classification] team raw count: ${raw.length}`);
                    const dup = raw.filter(e => rawIds.personal.has(e.id)).length;
                    console.info(`[Classification] duplicate IDs with personal: ${dup}`);
                    if (raw.length > 0 && dup / raw.length > 0.9) {
                        // 该 teamId 实际指向个人账号：返回的是同一批个人聊天，整批拒绝
                        console.warn(`[Classification] rejected team results: ${raw.length}（teamId=${team.id} 返回与个人聊天高度重复，判定为非团队账号）`);
                        const err = new Error('该团队标识返回的数据与个人聊天高度重复，已判定为非团队账号并拒绝');
                        err.isRejectedTeam = true;
                        throw err;
                    }
                    raw.forEach(e => rawIds.teams.add(e.id));
                    addAll(raw, teamTags(team)); // 只改写 workspace 维度；location 保持不变
                }
            };
        });

        // 单个来源加载：任何分支都 resolve（成功/失败/被拒绝都标记状态），绝不无限等待
        const loadSource = async (key, opts) => {
            const src = SOURCES[key];
            if (!src) return false;
            emitStatus(key, 'loading', { label: src.label });
            console.info(`[Exporter Picker] ${src.logTag} start: source=${src.label}`);
            const ts = performance.now();
            try {
                await src.run(opts);
                const elapsed = Math.round(performance.now() - ts);
                console.info(`[Exporter Picker] ${src.logTag} complete: source=${src.label} mergedTotal=${map.size} elapsed=${elapsed}ms`);
                emitStatus(key, 'done', { label: src.label });
                emitPartial();
                return true;
            } catch (err) {
                if (err?.isRejectedTeam) {
                    // 非团队账号：不是加载失败，从来源列表移除，不提供重试
                    emitStatus(key, 'invalid', { label: src.label });
                    return false;
                }
                const msg = err?.message || String(err);
                console.warn(`[Exporter Picker] ${src.logTag} failed: source=${src.label} status=${err?.status ?? 'n/a'} timeout=${Boolean(err?.isTimeout)} error=${msg}`);
                emitStatus(key, 'error', { label: src.label, error: msg });
                return false;
            }
        };

        const loadAll = async () => {
            console.info('[Exporter Picker] load start');
            await loadSource('personal'); // 个人成功后 onPartial 已触发，可立即 render
            await loadSource('projects');
            for (const team of teams) {
                await loadSource(`team:${team.id}`);
            }
            console.info(`[Exporter Picker] merge complete: count=${map.size} elapsed=${Math.round(performance.now() - t0)}ms`);
            // 分类核验：location（chat/project）互斥且合计等于总数；workspace 是独立维度，不参与相加
            const list = sortedList();
            let chatCount = 0;
            let projectCount = 0;
            let teamWsCount = 0;
            let unknownProjects = 0;
            let unknownTeams = 0;
            let outOfCatalog = 0;
            const catalogIds = new Set(projectCatalog.map(p => p.id));
            list.forEach(i => {
                if (i.location?.type === 'project') {
                    projectCount++;
                    if (!i.location.projectName) unknownProjects++;
                    if (!catalogIds.has(i.location.projectId)) outOfCatalog++;
                } else {
                    chatCount++;
                }
                if (i.workspace?.type === 'team') {
                    teamWsCount++;
                    if (!i.workspace.name) unknownTeams++;
                }
            });
            const overlap = (a, b) => { let n = 0; a.forEach(id => { if (b.has(id)) n++; }); return n; };
            console.info(`[Classification] final counts: chat=${chatCount} project=${projectCount} total=${list.length} (team workspace=${teamWsCount})`);
            console.info(`[Classification] chat+project === total: ${chatCount + projectCount === list.length}`);
            console.info('[Classification] chat/project overlap: 0（两个取值互斥，由构造保证）');
            console.info(`[Classification] project IDs not in catalog: ${outOfCatalog}`);
            console.info(`[Classification] unknown project count: ${unknownProjects}`);
            console.info(`[Classification] unknown team count: ${unknownTeams}`);
            console.info(`[Classification] personal/team raw overlap: ${overlap(rawIds.personal, rawIds.teams)}`);
            console.info(`[Classification] unique total: ${map.size}`);
            return list;
        };

        return { loadAll, loadSource, loadProject, seed, setCatalog, getList: sortedList, sourceKeys: Object.keys(SOURCES) };
    }

    // --- 统一聊天选择页 ---
    // 进入导出功能后直接展示统一的「全部聊天」列表：个人/项目/团队在同一个扁平数据集中，
    // 通过筛选条件区分；选择状态以 conversation ID 保存，筛选/搜索/排序/翻页均不丢失。
    // --- 统一聊天选择页（文件夹树 + 统一列表） ---
    // 左侧来源文件夹（全部/个人/项目/团队，项目与团队可展开），右侧统一聊天列表。
    // 选择状态以 conversation ID 保存在 state.selected，并持久化为 picker draft（localStorage），
    // 筛选/搜索/排序/翻页/展开折叠/意外关闭均不丢失；正式导出走既有 startSelectiveExportProcess。
    // 列表加载为渐进式：每个来源成功后立即合并显示，单个来源失败可单独重试；
    // 代际 token 保证同一时间只有一个有效加载任务，旧任务结果不得落地。
    function showConversationPicker(options = {}) {
        const { includeAttachments = false } = options;
        const existing = document.getElementById('export-dialog-overlay');
        if (existing) existing.remove();

        const PICKER_DRAFT_KEY = 'chatgpt_exporter_picker_draft';

        const overlay = document.createElement('div');
        overlay.id = 'export-dialog-overlay';
        Object.assign(overlay.style, {
            position: 'fixed', top: '0', left: '0', width: '100%', height: '100%',
            backgroundColor: 'rgba(0, 0, 0, 0.5)', zIndex: '99998',
            display: 'flex', alignItems: 'center', justifyContent: 'center'
        });

        const dialog = document.createElement('div');
        dialog.id = 'export-dialog';
        Object.assign(dialog.style, {
            background: '#fff', padding: '20px 24px', borderRadius: '12px',
            boxShadow: '0 5px 15px rgba(0,0,0,.3)',
            width: 'min(1120px, 92vw)', maxWidth: '92vw', height: '90vh',
            display: 'flex', flexDirection: 'column',
            fontFamily: 'sans-serif', color: '#333', boxSizing: 'border-box'
        });

        const state = {
            list: [],              // 统一数据集（按 conversation id 去重）
            filtered: [],          // 当前文件夹 + 筛选结果（完整数据集上过滤，不限当前页）
            selected: new Set(),   // 已勾选的 conversation ID
            folder: { type: 'all' }, // 当前文件夹：all / chat / project / team（chat/project 按 location 维度，team 按 workspace 维度）
            expandedProjects: true,
            expandedTeams: true,
            folderKeyMap: new Map(), // 树节点 key -> folder 描述（renderTree 时重建）
            query: '',
            timeRange: 'all',      // all / 7d / 30d / 90d / custom
            startDate: '',
            endDate: '',
            sortOrder: 'desc',     // desc=最新优先 / asc=最早优先
            page: 1,
            pageSize: 50,
            loading: false,
            cacheSavedAt: null,
            includeAttachments: Boolean(includeAttachments),
            batchSize: 50,
            lastBulkOp: null,      // 最近一次整组操作 { select, ids, label }，用于「撤销」
            loadGeneration: 0,     // 加载代际 token：只有最新一代的结果允许落地
            sources: new Map(),    // 来源状态：key -> { label, status: loading/done/error, error }
            projects: [],          // 权威项目目录 [{id, title}]（含 0 条聊天的项目也显示在左侧）
            catalogComplete: false, // 完整 catalog 分页结束后才为 true（v4 原子缓存标记）
            projectStatus: new Map(), // projectId -> { status: loading/done/error, count, error }
            teams: detectTeamWorkspaces(), // 打开时已知团队（加载中即可展示团队节点）
            loader: null           // 当前 createUnifiedListLoader 实例
        };

        // 两个独立维度：location（chat/project，内容归属）与 workspace（personal/team，工作区）
        const itemLoc = (item) => (item.location?.type === 'project' ? 'project' : 'chat');
        const itemWs = (item) => (item.workspace?.type === 'team' ? 'team' : 'personal');
        // 行标签：位置标签（聊天 / 项目：名称）+ 团队工作区标签（仅团队聊天追加）
        const sourceTags = (item) => {
            const loc = itemLoc(item);
            const tags = [{
                text: loc === 'project' ? `项目：${item.location?.projectName || '项目'}` : '聊天',
                cls: loc === 'project' ? 'cgx-tag-project' : 'cgx-tag-personal'
            }];
            if (itemWs(item) === 'team') {
                tags.push({ text: `团队：${item.workspace?.name || '团队'}`, cls: 'cgx-tag-team' });
            }
            return tags;
        };

        // 文件夹作用域：始终基于完整统一数据集，与分页无关。
        // chat/project 按 location 维度；team 按 workspace 维度（工作区筛选，不与 chat/project 相加）
        const folderScope = (folder) => {
            if (!folder || folder.type === 'all') return state.list;
            if (folder.type === 'chat') return state.list.filter(i => itemLoc(i) === 'chat');
            if (folder.type === 'project') {
                if (folder.projectId) return state.list.filter(i => i.location?.type === 'project' && i.location.projectId === folder.projectId);
                return state.list.filter(i => itemLoc(i) === 'project');
            }
            if (folder.type === 'team') {
                if (folder.teamId) return state.list.filter(i => i.workspace?.type === 'team' && i.workspace.id === folder.teamId);
                return state.list.filter(i => itemWs(i) === 'team');
            }
            return state.list;
        };
        const folderEquals = (a, b) => a && b && a.type === b.type
            && (a.projectId || null) === (b.projectId || null)
            && (a.teamId || null) === (b.teamId || null);

        // --- 选择草稿：独立于正式 Selection Manifest，仅在正式开始导出后清除 ---
        const saveDraft = () => {
            try {
                localStorage.setItem(PICKER_DRAFT_KEY, JSON.stringify({
                    selectedIds: Array.from(state.selected),
                    includeAttachments: state.includeAttachments,
                    batchSize: state.batchSize,
                    savedAt: new Date().toISOString()
                }));
            } catch (_) {}
        };
        const loadDraft = () => {
            try {
                const raw = localStorage.getItem(PICKER_DRAFT_KEY);
                if (!raw) return null;
                const d = JSON.parse(raw);
                if (!d || !Array.isArray(d.selectedIds)) return null;
                return d;
            } catch (_) { return null; }
        };
        const clearDraft = () => { try { localStorage.removeItem(PICKER_DRAFT_KEY); } catch (_) {} };

        const onKeyDown = (e) => {
            if (e.key !== 'Escape') return;
            e.preventDefault();
            e.stopPropagation();
            requestClose();
        };
        const closeDialog = () => {
            state.loadGeneration++; // 弹窗关闭：进行中的加载任务结果一律失效
            document.removeEventListener('keydown', onKeyDown, true);
            if (document.body.contains(overlay)) document.body.removeChild(overlay);
        };
        // 有选择时关闭需确认；草稿已逐次保存，退出不丢选择
        const requestClose = () => {
            if (state.selected.size === 0) { closeDialog(); return; }
            if (overlay.querySelector('#cgx-confirm-exit')) return;
            const box = document.createElement('div');
            box.id = 'cgx-confirm-exit';
            Object.assign(box.style, {
                position: 'absolute', top: '50%', left: '50%', transform: 'translate(-50%, -50%)',
                background: '#fff', padding: '20px', borderRadius: '10px', width: '320px',
                boxShadow: '0 8px 30px rgba(0,0,0,.35)', zIndex: '99999'
            });
            box.innerHTML = `
                <div style="font-size: 15px; font-weight: bold; margin-bottom: 6px;">退出聊天选择？</div>
                <div style="font-size: 13px; color: #666; margin-bottom: 14px;">已选择的聊天将保留，下次打开可继续。</div>
                <div style="display: flex; justify-content: flex-end; gap: 8px;">
                    <button id="cgx-confirm-stay" style="padding: 8px 12px; border: 1px solid #ccc; border-radius: 6px; background: #fff; cursor: pointer;">继续选择</button>
                    <button id="cgx-confirm-leave" style="padding: 8px 12px; border: none; border-radius: 6px; background: #10a37f; color: #fff; cursor: pointer;">退出</button>
                </div>
            `;
            overlay.appendChild(box);
            box.querySelector('#cgx-confirm-stay').onclick = () => box.remove();
            box.querySelector('#cgx-confirm-leave').onclick = () => closeDialog();
        };

        // 整组操作提示（含「撤销」，只撤销这一次操作；不用 timer，下一次操作自然替换）
        const showBulkToast = (text) => {
            const toast = dialog.querySelector('#bulk-toast');
            if (!toast) return;
            toast.style.display = 'flex';
            toast.innerHTML = '';
            const span = document.createElement('span');
            span.textContent = text;
            const undo = document.createElement('button');
            undo.textContent = '撤销';
            undo.style.cssText = 'border:none;background:none;color:#1d4ed8;cursor:pointer;font-size:12px;padding:0 0 0 8px;text-decoration:underline;';
            undo.onclick = () => {
                const op = state.lastBulkOp;
                if (!op) return;
                op.ids.forEach(id => { if (op.select) state.selected.delete(id); else state.selected.add(id); });
                state.lastBulkOp = null;
                toast.style.display = 'none';
                saveDraft();
                renderTree();
                renderList();
            };
            toast.appendChild(span);
            toast.appendChild(undo);
        };

        // 文件夹整组选中/取消：按 conversation ID 操作完整文件夹数据，不受分页影响
        const bulkSetFolder = (folder, labelText) => {
            const scope = folderScope(folder);
            const selCount = scope.reduce((n, i) => n + (state.selected.has(i.id) ? 1 : 0), 0);
            const select = selCount < scope.length; // 未全选→全选；已全选→全取消
            const affected = [];
            scope.forEach(i => {
                const has = state.selected.has(i.id);
                if (select && !has) { state.selected.add(i.id); affected.push(i.id); }
                if (!select && has) { state.selected.delete(i.id); affected.push(i.id); }
            });
            state.lastBulkOp = { select, ids: affected, label: labelText };
            showBulkToast(select
                ? `已选择“${labelText}”的 ${affected.length} 条聊天`
                : `已取消“${labelText}”的 ${affected.length} 条聊天`);
            saveDraft();
            renderTree();
            renderList();
        };

        // 在当前文件夹范围内应用搜索 + 时间筛选 + 排序；筛选变化回到第 1 页
        const applyFilters = () => {
            const base = folderScope(state.folder);
            buildSearchIndex(base);
            const parsed = parseSearchQuery(state.query);
            const hasQuery = Boolean(parsed.and.length || parsed.not.length || parsed.title.length || parsed.project.length);
            let startBound = null;
            let endBound = null;
            const now = Math.floor(Date.now() / 1000);
            if (state.timeRange === '7d') startBound = now - 7 * 86400;
            else if (state.timeRange === '30d') startBound = now - 30 * 86400;
            else if (state.timeRange === '90d') startBound = now - 90 * 86400;
            else if (state.timeRange === 'custom') {
                startBound = parseDateInputToEpoch(state.startDate, false);
                endBound = parseDateInputToEpoch(state.endDate, true);
            }
            state.filtered = base.filter(item => {
                if (hasQuery && !matchesSearchQuery(item, parsed)) return false;
                if (startBound || endBound) {
                    const ts = normalizeEpochSeconds(item.update_time || 0);
                    if (!ts) return false;
                    if (startBound && ts < startBound) return false;
                    if (endBound && ts > endBound) return false;
                }
                return true;
            });
            const dir = state.sortOrder === 'asc' ? 1 : -1;
            state.filtered.sort((a, b) => dir * ((a.update_time || 0) - (b.update_time || 0)));
            state.page = 1;
        };

        // 左侧文件夹树：计数基于完整数据集；复选框为三态（未选/半选/全选）
        // 加载期间按来源显示「加载中…」，失败的来源显示「重试」
        const renderTree = () => {
            const treeEl = dialog.querySelector('#folder-tree');
            if (!treeEl) return;
            treeEl.innerHTML = '';
            state.folderKeyMap = new Map();

            const projectCounts = new Map(); // projectId -> 实际唯一聊天数（来自各项目 conversations 端点）
            const teamCounts = new Map();    // workspaceId -> count（workspace 维度，不与 chat/project 相加）
            let chatCount = 0;
            let projectCount = 0;
            let teamCount = 0;
            state.list.forEach(i => {
                if (itemLoc(i) === 'project') {
                    projectCount++;
                    if (i.location?.projectId) projectCounts.set(i.location.projectId, (projectCounts.get(i.location.projectId) || 0) + 1);
                } else {
                    chatCount++;
                }
                if (itemWs(i) === 'team' && i.workspace?.id) {
                    teamCount++;
                    teamCounts.set(i.workspace.id, (teamCounts.get(i.workspace.id) || 0) + 1);
                }
            });
            // 已知团队 = 打开时验证检测到的 ∪ 数据中实际出现的（兜底）；无真实团队时不显示团队节点
            const teamRows = new Map(); // id -> name
            state.teams.forEach(t => teamRows.set(t.id, t.name || '团队'));
            state.list.forEach(i => {
                if (itemWs(i) === 'team' && i.workspace?.id && !teamRows.has(i.workspace.id)) {
                    teamRows.set(i.workspace.id, i.workspace.name || '团队');
                }
            });

            const makeNode = ({ key, label, count, depth, folder, toggle, statusKey, projectId }) => {
                state.folderKeyMap.set(key, folder);
                const row = document.createElement('div');
                row.className = 'cgx-folder' + (folderEquals(state.folder, folder) ? ' cgx-folder-active' : '');
                row.style.paddingLeft = `${6 + depth * 18}px`;
                row.dataset.folderKey = key;

                const cb = document.createElement('input');
                cb.type = 'checkbox';
                cb.dataset.folderKey = key;
                cb.className = 'cgx-folder-cb';
                const scope = folderScope(folder);
                const selCount = scope.reduce((n, i) => n + (state.selected.has(i.id) ? 1 : 0), 0);
                cb.checked = scope.length > 0 && selCount === scope.length;
                cb.indeterminate = selCount > 0 && selCount < scope.length;
                row.appendChild(cb);

                if (toggle) {
                    const arrow = document.createElement('span');
                    arrow.className = 'cgx-folder-arrow';
                    arrow.dataset.toggle = toggle;
                    arrow.textContent = (toggle === 'projects' ? state.expandedProjects : state.expandedTeams) ? '▾' : '▸';
                    row.appendChild(arrow);
                }

                const name = document.createElement('span');
                name.className = 'cgx-folder-label';
                name.textContent = label;
                name.title = label;
                row.appendChild(name);

                // 项目子节点状态来自 projectStatus（目录加载完成后逐项目更新）；其余节点仍看 sources
                const srcStatus = projectId
                    ? (state.projectStatus.get(projectId)?.status || null)
                    : (statusKey ? state.sources.get(statusKey)?.status : null);
                if (srcStatus === 'loading') {
                    const loading = document.createElement('span');
                    loading.className = 'cgx-folder-count';
                    loading.textContent = '加载中…';
                    row.appendChild(loading);
                } else if (srcStatus === 'error') {
                    const retry = document.createElement('button');
                    retry.type = 'button';
                    retry.className = 'cgx-folder-retry';
                    if (projectId) retry.dataset.retryProject = projectId;
                    else retry.dataset.retryKey = statusKey;
                    retry.textContent = '重试';
                    row.appendChild(retry);
                } else {
                    const cnt = document.createElement('span');
                    cnt.className = 'cgx-folder-count';
                    cnt.textContent = String(count);
                    row.appendChild(cnt);
                }
                return row;
            };

            // 团队父节点状态：任一团队加载中 → 父节点显示「加载中…」
            // 无真实团队时整段隐藏；团队是 workspace 维度筛选，不参与 chat/project 计数相加
            const anyTeamLoading = teamRows.size > 0 && Array.from(teamRows.keys())
                .some(id => state.sources.get(`team:${id}`)?.status === 'loading');

            const frag = document.createDocumentFragment();
            frag.appendChild(makeNode({ key: 'all', label: '全部聊天', count: state.list.length, depth: 0, folder: { type: 'all' } }));
            frag.appendChild(makeNode({ key: 'chat', label: '聊天', count: chatCount, depth: 0, folder: { type: 'chat' }, statusKey: 'personal' }));
            // 项目行 = 权威项目目录（含 0 条聊天的项目也显示）；数量为该项目 conversations 端点的实际唯一 ID 数
            frag.appendChild(makeNode({ key: 'project', label: '项目', count: projectCount, depth: 0, folder: { type: 'project' }, toggle: 'projects', statusKey: 'projects' }));
            if (state.expandedProjects) {
                [...state.projects]
                    .sort((a, b) => a.title.localeCompare(b.title))
                    .forEach(p => {
                        frag.appendChild(makeNode({
                            key: `project:${p.id}`, label: p.title, count: projectCounts.get(p.id) || 0,
                            depth: 1, folder: { type: 'project', projectId: p.id, projectName: p.title },
                            projectId: p.id
                        }));
                    });
            }
            if (teamRows.size > 0) {
                frag.appendChild(makeNode({
                    key: 'team', label: '团队', count: teamCount, depth: 0,
                    folder: { type: 'team' }, toggle: 'teams',
                    statusKey: anyTeamLoading ? 'team:__loading__' : null
                }));
            }
            if (anyTeamLoading) {
                // 让父节点显示加载中：借一个不存在的 key 仅取状态文本
                state.sources.set('team:__loading__', { label: '团队', status: 'loading' });
            } else {
                state.sources.delete('team:__loading__');
            }
            if (teamRows.size > 0 && state.expandedTeams) {
                Array.from(teamRows, ([id, name]) => ({ id, name, n: teamCounts.get(id) || 0 }))
                    .sort((a, b) => a.name.localeCompare(b.name))
                    .forEach(({ id, name, n }) => {
                        frag.appendChild(makeNode({ key: `team:${id}`, label: name, count: n, depth: 1, folder: { type: 'team', teamId: id }, statusKey: `team:${id}` }));
                    });
            }
            treeEl.appendChild(frag);
        };

        // 失败来源面板（「查看失败来源」展开）
        const renderFailedSources = () => {
            const panel = dialog.querySelector('#failed-sources');
            if (!panel) return;
            panel.innerHTML = '';
            const failed = Array.from(state.sources.entries())
                .filter(([key, s]) => s.status === 'error' && key !== 'team:__loading__');
            if (failed.length === 0) {
                panel.textContent = '没有失败的来源。';
                return;
            }
            failed.forEach(([key, s]) => {
                const row = document.createElement('div');
                row.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:4px;';
                const text = document.createElement('span');
                text.textContent = `${s.label}：${s.error || '未知错误'}`;
                const retry = document.createElement('button');
                retry.type = 'button';
                retry.dataset.retryKey = key;
                retry.style.cssText = 'padding:4px 10px;border:1px solid #ccc;border-radius:6px;background:#fff;cursor:pointer;flex:none;';
                retry.textContent = '重试';
                row.appendChild(text);
                row.appendChild(retry);
                panel.appendChild(row);
            });
        };

        // 只更新计数行/按钮状态，不触碰列表 DOM
        const updateSummary = () => {
            const statusEl = dialog.querySelector('#conv-status');
            const exportBtn = dialog.querySelector('#export-selected-btn');
            const footerSelected = dialog.querySelector('#footer-selected');
            const refreshBtn = dialog.querySelector('#refresh-list-btn');
            if (refreshBtn) refreshBtn.disabled = state.loading; // 刷新期间禁用，防止叠加任务
            if (exportBtn) {
                exportBtn.disabled = state.loading || state.selected.size === 0;
                exportBtn.textContent = `导出已选择的 ${state.selected.size} 条`;
            }
            if (footerSelected) footerSelected.textContent = `已选择 ${state.selected.size} 条`;
            const failedCount = Array.from(state.sources.entries())
                .filter(([key, s]) => s.status === 'error' && key !== 'team:__loading__').length;
            if (statusEl) {
                const cacheNote = state.cacheSavedAt
                    ? `（缓存于 ${new Date(state.cacheSavedAt).toLocaleString()}，点「刷新列表」更新）`
                    : '';
                const loadingNote = state.loading ? '（加载中…）' : '';
                statusEl.textContent = `全部聊天：${state.list.length}　当前结果：${state.filtered.length}　已选择：${state.selected.size}${loadingNote}${cacheNote}`;
            }
            const failedBtn = dialog.querySelector('#failed-sources-btn');
            if (failedBtn) {
                failedBtn.style.display = failedCount > 0 ? '' : 'none';
                failedBtn.textContent = `另有 ${failedCount} 个来源加载失败`;
                const panel = dialog.querySelector('#failed-sources');
                if (panel) {
                    if (failedCount === 0) panel.style.display = 'none';
                    else if (panel.style.display !== 'none') renderFailedSources();
                }
            }
        };

        const renderList = () => {
            const listEl = dialog.querySelector('#conv-list');
            const pageInfo = dialog.querySelector('#page-info');
            const prevBtn = dialog.querySelector('#page-prev-btn');
            const nextBtn = dialog.querySelector('#page-next-btn');
            updateSummary();

            listEl.innerHTML = '';
            const totalPages = Math.max(1, Math.ceil(state.filtered.length / state.pageSize));
            if (state.page > totalPages) state.page = totalPages;

            if (state.filtered.length === 0) {
                // 失败来源卡片 + 仍在加载提示，区分「还在加载」和「已经失败」
                const failed = Array.from(state.sources.entries())
                    .filter(([key, s]) => s.status === 'error' && key !== 'team:__loading__');
                const anyLoading = Array.from(state.sources.values()).some(s => s.status === 'loading');
                failed.forEach(([key, s]) => {
                    const card = document.createElement('div');
                    card.className = 'cgx-error-card';
                    const title = document.createElement('div');
                    title.style.fontWeight = 'bold';
                    title.textContent = `${s.label}加载失败`;
                    const detail = document.createElement('div');
                    detail.style.cssText = 'font-size:12px;color:#666;margin:4px 0 8px 0;';
                    detail.textContent = `错误：${s.error || '未知错误'}`;
                    const retry = document.createElement('button');
                    retry.type = 'button';
                    retry.dataset.retryKey = key;
                    retry.style.cssText = 'padding:6px 12px;border:1px solid #ccc;border-radius:6px;background:#fff;cursor:pointer;';
                    retry.textContent = `重试${s.label}`;
                    card.appendChild(title);
                    card.appendChild(detail);
                    card.appendChild(retry);
                    listEl.appendChild(card);
                });
                if (anyLoading) {
                    const loadingDiv = document.createElement('div');
                    loadingDiv.style.cssText = 'color:#999;padding:8px 4px;';
                    loadingDiv.textContent = '其他来源仍在加载…';
                    listEl.appendChild(loadingDiv);
                }
                if (failed.length === 0 && !anyLoading) {
                    const empty = document.createElement('div');
                    empty.textContent = '没有匹配的聊天。';
                    empty.style.color = '#999';
                    empty.style.padding = '8px 4px';
                    listEl.appendChild(empty);
                }
            } else {
                // 分页渲染：每页最多 pageSize 行，DocumentFragment 一次挂载，不一次插入全部 DOM
                const start = (state.page - 1) * state.pageSize;
                const pageItems = state.filtered.slice(start, start + state.pageSize);
                const fragment = document.createDocumentFragment();
                pageItems.forEach(item => {
                    const label = document.createElement('label');
                    label.className = 'cgx-row';

                    const checkbox = document.createElement('input');
                    checkbox.type = 'checkbox';
                    checkbox.dataset.convId = item.id;
                    checkbox.checked = state.selected.has(item.id); // Set O(1) 查询

                    const content = document.createElement('div');
                    content.className = 'cgx-content';

                    const title = document.createElement('div');
                    title.className = 'cgx-title';
                    title.textContent = item.title || 'Untitled Conversation';

                    const meta = document.createElement('div');
                    meta.className = 'cgx-meta';
                    meta.textContent = `更新：${formatTimestamp(item.update_time) || '未知'}`;

                    content.appendChild(title);
                    content.appendChild(meta);

                    const tags = document.createElement('div');
                    tags.className = 'cgx-tags';
                    sourceTags(item).forEach(t => {
                        const tag = document.createElement('span');
                        tag.className = t.cls;
                        tag.textContent = t.text;
                        tags.appendChild(tag);
                    });
                    if (item.is_archived) {
                        const archivedTag = document.createElement('span');
                        archivedTag.className = 'cgx-tag-archived';
                        archivedTag.textContent = '已归档';
                        tags.appendChild(archivedTag);
                    }
                    content.appendChild(tags);

                    label.appendChild(checkbox);
                    label.appendChild(content);
                    fragment.appendChild(label);
                });
                listEl.appendChild(fragment);
            }

            if (pageInfo) pageInfo.textContent = `第 ${state.page} / ${totalPages} 页`;
            if (prevBtn) prevBtn.disabled = state.page <= 1;
            if (nextBtn) nextBtn.disabled = state.page >= totalPages;
        };

        // 写入缓存的项目目录：携带每个项目的索引完成状态；未完成索引的项目下次打开继续加载
        const projectsForCache = () => state.projects.map(p => ({
            id: p.id,
            title: p.title,
            indexed: state.projectStatus.get(p.id)?.status === 'done'
        }));

        // 单个来源重试：只重跑该来源，成功后合并并更新缓存
        const retrySource = (key) => {
            if (!state.loader || !state.loader.sourceKeys.includes(key)) return;
            const srcState = state.sources.get(key);
            if (srcState?.status === 'loading') return; // 正在加载，不叠加
            const generation = state.loadGeneration;
            state.loader.loadSource(key).then(ok => {
                if (generation !== state.loadGeneration) return; // 旧代际结果不得落地
                state.list = state.loader.getList();
                if (ok && state.list.length > 0) saveConvListCache('unified', 'all_v4', state.list, projectsForCache(), { catalogComplete: state.catalogComplete });
                applyFilters();
                renderTree();
                renderList();
            });
        };

        // 单个项目重试：只重跑该项目的聊天目录，成功后合并并更新缓存
        const retryProject = (projectId) => {
            if (!state.loader || typeof state.loader.loadProject !== 'function') return;
            if (state.projectStatus.get(projectId)?.status === 'loading') return; // 正在加载，不叠加
            const generation = state.loadGeneration;
            state.loader.loadProject(projectId).then(ok => {
                if (generation !== state.loadGeneration) return; // 旧代际结果不得落地
                state.list = state.loader.getList();
                if (ok && state.list.length > 0) saveConvListCache('unified', 'all_v4', state.list, projectsForCache(), { catalogComplete: state.catalogComplete });
                applyFilters();
                renderTree();
                renderList();
            });
        };

        // 创建加载器并接入 UI 回调；live() 是代际守卫（旧任务结果不得落地）
        const createLoader = (live) => createUnifiedListLoader({
            teams: state.teams,
            onStatus: (key, status, info) => {
                if (!live()) return; // 旧任务不得覆盖新任务状态
                if (status === 'invalid') {
                    // 与个人列表高度重复的假团队来源：从文件夹树中移除，不显示、不提供重试
                    state.sources.delete(key);
                    if (key.startsWith('team:')) {
                        const teamId = key.slice(5);
                        state.teams = state.teams.filter(t => t.id !== teamId);
                    }
                } else {
                    state.sources.set(key, { label: info.label || key, status, error: info.error });
                }
                renderTree();
                renderList();
            },
            onPartial: (list) => {
                if (!live()) return;
                state.list = list; // 渐进式：该来源/项目成功后立即更新显示
                applyFilters();
                renderTree();
                renderList();
            },
            onProjectCatalog: (catalog) => {
                if (!live()) return;
                state.projects = catalog; // 目录一到立即渲染全部项目文件夹（含 0 条聊天的项目）
                state.catalogComplete = true; // 完整 catalog 分页结束后才为 true（v4 原子缓存标记）
                catalog.forEach(p => state.projectStatus.set(p.id, { status: 'loading', count: 0, error: null }));
                renderTree();
            },
            onProjectStatus: (projectId, status, info = {}) => {
                if (!live()) return;
                const prev = state.projectStatus.get(projectId) || {};
                state.projectStatus.set(projectId, {
                    status,
                    count: info.count ?? prev.count ?? 0,
                    error: info.error || null
                });
                renderTree(); // 列表内容变化由随后的 onPartial 负责渲染
            }
        });

        // 部分缓存恢复：先显示缓存列表，再后台继续缺失项目的索引；
        // 目录本身不完整时重新完整拉取目录。不把部分结果当成完整结果。
        const resumeFromCache = (cachedList, indexedIds) => {
            const generation = ++state.loadGeneration;
            const live = () => generation === state.loadGeneration;
            state.sources.set('projects', { label: '项目', status: 'loading' });
            state.loading = true;
            state.loader = createLoader(live);
            state.loader.seed(cachedList.list);
            const useExistingCatalog = state.catalogComplete && state.projects.length > 0;
            if (useExistingCatalog) state.loader.setCatalog(state.projects, indexedIds);
            renderTree();
            renderList();
            state.loader.loadSource('projects', { useExistingCatalog }).then(() => {
                if (!live()) return;
                state.loading = false;
                state.list = state.loader.getList();
                if (state.list.length > 0) saveConvListCache('unified', 'all_v4', state.list, projectsForCache(), { catalogComplete: state.catalogComplete });
                applyFilters();
                renderTree();
                renderList();
                console.info('[Exporter Picker] render complete (resumed project indexing)');
            });
        };

        // 启动一轮完整加载：代际 +1 使旧任务失效；同一时间只有一个有效任务
        const startLoad = () => {
            const generation = ++state.loadGeneration;
            const live = () => generation === state.loadGeneration;
            state.sources = new Map();
            state.projects = [];
            state.projectStatus = new Map();
            state.catalogComplete = false;
            state.sources.set('personal', { label: '聊天', status: 'loading' });
            state.sources.set('projects', { label: '项目', status: 'loading' });
            state.teams.forEach(t => state.sources.set(`team:${t.id}`, { label: t.name || '团队', status: 'loading' }));
            state.loading = true;
            state.cacheSavedAt = null;
            state.loader = createLoader(live);
            renderTree();
            renderList();
            return state.loader.loadAll()
                .then(() => {
                    if (!live()) return;
                    state.loading = false;
                    state.list = state.loader.getList();
                    if (state.list.length > 0) saveConvListCache('unified', 'all_v4', state.list, projectsForCache(), { catalogComplete: state.catalogComplete });
                    applyFilters();
                    renderTree();
                    renderList();
                    console.info('[Exporter Picker] render complete');
                })
                .catch(err => {
                    // loadAll 不会 reject（来源级已 catch），此处兜底保证 loading 一定结束
                    if (!live()) return;
                    state.loading = false;
                    console.warn('[Exporter Picker] load aborted unexpectedly:', err?.message || err);
                    renderTree();
                    renderList();
                });
        };

        const renderBase = () => {
            dialog.innerHTML = `
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px;">
                    <h2 style="margin: 0; font-size: 18px;">选择要导出的聊天</h2>
                    <button id="picker-close-x" title="关闭" style="border: none; background: none; font-size: 18px; cursor: pointer; color: #666; padding: 4px 8px;">✕</button>
                </div>
                <div style="display: flex; gap: 8px; margin-bottom: 8px; align-items: center;">
                    <input id="conv-search" type="text" placeholder="搜索聊天标题"
                        style="flex: 1; min-width: 0; padding: 8px; border-radius: 6px; border: 1px solid #ccc; box-sizing: border-box;">
                    <select id="filter-time" style="padding: 8px 28px 8px 8px; border-radius: 6px; border: 1px solid #ccc;">
                        <option value="all">全部时间</option>
                        <option value="7d">最近 7 天</option>
                        <option value="30d">最近 30 天</option>
                        <option value="90d">最近 90 天</option>
                        <option value="custom">自定义范围</option>
                    </select>
                    <select id="filter-sort" style="padding: 8px 28px 8px 8px; border-radius: 6px; border: 1px solid #ccc;">
                        <option value="desc">最新优先</option>
                        <option value="asc">最早优先</option>
                    </select>
                    <button id="clear-filters-btn" style="padding: 8px 12px; border: 1px solid #ccc; border-radius: 6px; background: #fff; cursor: pointer;">清除筛选</button>
                    <button id="resume-export-btn" style="display: none; padding: 4px 10px; border: 1px solid #f59e0b; border-radius: 6px; background: #fffbeb; color: #92400e; cursor: pointer; font-weight: bold; font-size: 12px;">当前导出任务</button>
                    <button id="refresh-list-btn" style="padding: 4px 10px; border: 1px solid #ccc; border-radius: 6px; background: #fff; cursor: pointer; font-size: 12px;">🔄 刷新列表</button>
                </div>
                <div id="custom-date-row" style="display: none; margin-bottom: 8px; align-items: center; gap: 8px;">
                    <input id="filter-start-date" type="date" style="padding: 8px; border-radius: 6px; border: 1px solid #ccc;">
                    <span style="color: #666; font-size: 12px;">至</span>
                    <input id="filter-end-date" type="date" style="padding: 8px; border-radius: 6px; border: 1px solid #ccc;">
                </div>
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
                    <div id="conv-status" style="font-size: 12px; color: #666;">正在加载列表...</div>
                    <div style="display: flex; gap: 12px; align-items: center;">
                        <button id="failed-sources-btn" style="display: none; border: none; background: none; color: #dc2626; cursor: pointer; font-size: 12px; padding: 0;"></button>
                        <button id="select-filtered-btn" style="border: none; background: none; color: #1d4ed8; cursor: pointer; font-size: 12px; padding: 0;">选择当前结果</button>
                        <button id="unselect-filtered-btn" style="border: none; background: none; color: #1d4ed8; cursor: pointer; font-size: 12px; padding: 0;">取消当前结果</button>
                    </div>
                </div>
                <div id="failed-sources" style="display: none; margin-bottom: 8px; padding: 8px 10px; border: 1px solid #fca5a5; border-radius: 8px; background: #fef2f2; font-size: 12px;"></div>
                <div style="display: flex; flex: 1; min-height: 0; gap: 12px;">
                    <div id="folder-tree" style="width: 240px; flex: none; overflow-y: auto; border: 1px solid #e5e7eb; border-radius: 8px; padding: 6px 4px; background: #fff;"></div>
                    <div style="flex: 1; min-width: 0; display: flex; flex-direction: column;">
                        <div id="conv-list" style="flex: 1; min-height: 0; overflow-y: auto; border: 1px solid #e5e7eb; border-radius: 8px; padding: 8px; background: #fff;"></div>
                        <div style="display: flex; justify-content: center; align-items: center; gap: 12px; padding-top: 8px;">
                            <button id="page-prev-btn" style="padding: 4px 12px; border: 1px solid #ccc; border-radius: 6px; background: #fff; cursor: pointer;">上一页</button>
                            <span id="page-info" style="font-size: 12px; color: #666;">第 1 / 1 页</span>
                            <button id="page-next-btn" style="padding: 4px 12px; border: 1px solid #ccc; border-radius: 6px; background: #fff; cursor: pointer;">下一页</button>
                        </div>
                    </div>
                </div>
                <div id="bulk-toast" style="display: none; align-items: center; margin-top: 8px; font-size: 12px; color: #333;"></div>
                <div id="settings-panel" style="display: none; margin-top: 8px; padding: 10px 12px; border: 1px solid #d1d5db; border-radius: 8px; background: #f9fafb;">
                    <label style="display: flex; align-items: flex-start; gap: 8px; cursor: pointer; margin-bottom: 8px;">
                        <input id="include-attachments-picker" type="checkbox" ${state.includeAttachments ? 'checked' : ''} style="margin-top: 2px;">
                        <span>
                            <strong style="display: block; font-size: 13px;">同时下载上传和生成的附件</strong>
                            <span style="display: block; margin-top: 2px; color: #666; font-size: 12px;">默认关闭；开启后导出时间和 ZIP 体积可能明显增加。</span>
                        </span>
                    </label>
                    <div style="display: flex; align-items: center; gap: 8px; font-size: 13px;">
                        <span style="color: #666;">每个 ZIP 最多：</span>
                        <input id="batch-size-input" type="number" min="1" value="${state.batchSize}" style="width: 64px; padding: 6px; border-radius: 6px; border: 1px solid #ccc; box-sizing: border-box;">
                    </div>
                </div>
                <div style="display: flex; align-items: center; margin-top: 12px;">
                    <div style="display: flex; gap: 8px; align-items: center;">
                        <button id="settings-btn" style="padding: 8px 12px; border: 1px solid #ccc; border-radius: 6px; background: #fff; cursor: pointer;">导出设置</button>
                        <button id="clear-selection-btn" style="border: none; background: none; color: #666; cursor: pointer; font-size: 13px; padding: 8px 4px;">清空选择</button>
                    </div>
                    <div id="footer-selected" style="flex: 1; text-align: center; font-size: 13px; color: #333;">已选择 0 条</div>
                    <div style="display: flex; gap: 32px; align-items: center;">
                        <button id="cancel-btn" style="padding: 8px 12px; border: 1px solid #ccc; border-radius: 6px; background: #fff; cursor: pointer;">取消</button>
                        <button id="export-selected-btn" style="padding: 8px 16px; border: none; border-radius: 6px; background: #10a37f; color: #fff; cursor: pointer; font-weight: bold;" disabled>导出已选择的 0 条</button>
                    </div>
                </div>
            `;

            // 列表行 + 文件夹树 + 错误卡片样式一次性注入
            if (!dialog.querySelector('#cgx-picker-style')) {
                const style = document.createElement('style');
                style.id = 'cgx-picker-style';
                style.textContent = `
                    #conv-list .cgx-row{display:flex;gap:8px;padding:8px;border:1px solid #e5e7eb;border-radius:6px;margin-bottom:8px;cursor:pointer;align-items:flex-start;}
                    #conv-list .cgx-content{flex:1;min-width:0;}
                    #conv-list .cgx-title{font-weight:bold;font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
                    #conv-list .cgx-meta{font-size:12px;color:#666;}
                    #conv-list .cgx-tags{margin-top:6px;display:flex;gap:6px;flex-wrap:wrap;}
                    #conv-list .cgx-tag-personal{background:#f3f4f6;color:#374151;padding:2px 6px;border-radius:999px;font-size:11px;}
                    #conv-list .cgx-tag-project{background:#eef2ff;color:#4338ca;padding:2px 6px;border-radius:999px;font-size:11px;}
                    #conv-list .cgx-tag-team{background:#ecfdf5;color:#047857;padding:2px 6px;border-radius:999px;font-size:11px;}
                    #conv-list .cgx-tag-archived{background:#fef3c7;color:#92400e;padding:2px 6px;border-radius:999px;font-size:11px;}
                    #conv-list .cgx-error-card{border:1px solid #fca5a5;border-radius:8px;background:#fef2f2;padding:10px 12px;margin-bottom:8px;}
                    #folder-tree .cgx-folder{display:flex;align-items:center;gap:6px;padding:6px 6px;border-radius:6px;cursor:pointer;font-size:13px;}
                    #folder-tree .cgx-folder:hover{background:#f3f4f6;}
                    #folder-tree .cgx-folder-active{background:#e0e7ff;font-weight:bold;}
                    #folder-tree .cgx-folder-cb{flex:none;margin:0;}
                    #folder-tree .cgx-folder-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
                    #folder-tree .cgx-folder-count{color:#666;font-size:12px;flex:none;}
                    #folder-tree .cgx-folder-arrow{cursor:pointer;color:#666;width:14px;flex:none;user-select:none;text-align:center;}
                    #folder-tree .cgx-folder-retry{border:1px solid #ccc;border-radius:4px;background:#fff;cursor:pointer;font-size:11px;padding:1px 6px;color:#dc2626;flex:none;}
                `;
                dialog.appendChild(style);
            }

            // 聊天行 checkbox 事件委托：勾选只更新计数/草稿，不重建列表
            const listContainer = dialog.querySelector('#conv-list');
            listContainer.addEventListener('change', (e) => {
                const id = e.target?.dataset?.convId;
                if (!id) return;
                if (e.target.checked) {
                    state.selected.add(id);
                } else {
                    state.selected.delete(id);
                }
                saveDraft();
                updateSummary();
                renderTree(); // 文件夹三态联动
            });
            // 错误卡片「重试」按钮（事件委托）
            listContainer.addEventListener('click', (e) => {
                const retryKey = e.target?.dataset?.retryKey;
                if (retryKey) retrySource(retryKey);
            });

            // 文件夹树事件委托：重试=重跑该来源，箭头=展开/折叠，复选框=整组选中/取消，其余=切换当前文件夹
            const treeEl = dialog.querySelector('#folder-tree');
            treeEl.addEventListener('click', (e) => {
                const retryProjectId = e.target?.dataset?.retryProject;
                if (retryProjectId) { retryProject(retryProjectId); return; }
                const retryKey = e.target?.dataset?.retryKey;
                if (retryKey) { retrySource(retryKey); return; }
                const toggle = e.target?.dataset?.toggle;
                if (toggle) {
                    if (toggle === 'projects') state.expandedProjects = !state.expandedProjects;
                    if (toggle === 'teams') state.expandedTeams = !state.expandedTeams;
                    renderTree();
                    return;
                }
                if (e.target?.classList?.contains('cgx-folder-cb')) return; // 复选框走 change
                const row = e.target?.closest?.('.cgx-folder');
                const folder = row && state.folderKeyMap.get(row.dataset.folderKey);
                if (!folder) return;
                state.folder = folder;
                applyFilters();
                renderTree();
                renderList();
            });
            treeEl.addEventListener('change', (e) => {
                const key = e.target?.dataset?.folderKey;
                const folder = key && state.folderKeyMap.get(key);
                if (!folder) return;
                const labelText = row2Label(folder);
                bulkSetFolder(folder, labelText);
            });

            const searchInput = dialog.querySelector('#conv-search');
            const timeSelect = dialog.querySelector('#filter-time');
            const sortSelect = dialog.querySelector('#filter-sort');
            const customDateRow = dialog.querySelector('#custom-date-row');
            const startDateInput = dialog.querySelector('#filter-start-date');
            const endDateInput = dialog.querySelector('#filter-end-date');

            const existingTask = loadExportTask();
            const resumeBtn = dialog.querySelector('#resume-export-btn');
            if (existingTask && resumeBtn) {
                const prog = getTaskProgress(existingTask);
                resumeBtn.style.display = '';
                resumeBtn.textContent = prog.pending.length > 0
                    ? `📋 当前导出任务 (剩余 ${prog.pending.length})`
                    : '📋 当前导出任务 (已完成)';
                resumeBtn.title = `Selection ${existingTask.selection_id}：已导出 ${prog.exported}/${prog.selected}`;
                resumeBtn.onclick = () => {
                    closeDialog();
                    showExportTaskDialog();
                };
            }

            let searchRafId = 0;
            searchInput.oninput = (e) => {
                state.query = e.target.value || '';
                // 即时过滤；千级 metadata 的过滤+排序 < 2ms，合并到下一帧即可
                if (searchRafId) cancelAnimationFrame(searchRafId);
                searchRafId = requestAnimationFrame(() => {
                    searchRafId = 0;
                    applyFilters();
                    renderList();
                });
            };
            timeSelect.onchange = (e) => {
                state.timeRange = e.target.value;
                customDateRow.style.display = state.timeRange === 'custom' ? 'flex' : 'none';
                applyFilters();
                renderList();
            };
            startDateInput.onchange = (e) => {
                state.startDate = e.target.value || '';
                applyFilters();
                renderList();
            };
            endDateInput.onchange = (e) => {
                state.endDate = e.target.value || '';
                applyFilters();
                renderList();
            };
            sortSelect.onchange = (e) => {
                state.sortOrder = e.target.value;
                applyFilters();
                renderList();
            };
            dialog.querySelector('#clear-filters-btn').onclick = () => {
                // 只恢复搜索/时间筛选，不清除已勾选的聊天，不切换当前文件夹
                state.query = ''; searchInput.value = '';
                state.timeRange = 'all'; timeSelect.value = 'all';
                state.startDate = ''; state.endDate = '';
                startDateInput.value = ''; endDateInput.value = '';
                customDateRow.style.display = 'none';
                applyFilters();
                renderList();
            };
            // 选择操作只作用于「当前文件夹 + 筛选结果」（完整数据集过滤后的全部条目，不限当前页）
            dialog.querySelector('#select-filtered-btn').onclick = () => {
                state.filtered.forEach(item => state.selected.add(item.id));
                saveDraft();
                renderTree();
                renderList();
            };
            dialog.querySelector('#unselect-filtered-btn').onclick = () => {
                state.filtered.forEach(item => state.selected.delete(item.id));
                saveDraft();
                renderTree();
                renderList();
            };
            dialog.querySelector('#page-prev-btn').onclick = () => {
                if (state.page > 1) { state.page--; renderList(); }
            };
            dialog.querySelector('#page-next-btn').onclick = () => {
                const totalPages = Math.max(1, Math.ceil(state.filtered.length / state.pageSize));
                if (state.page < totalPages) { state.page++; renderList(); }
            };
            dialog.querySelector('#settings-btn').onclick = () => {
                const panel = dialog.querySelector('#settings-panel');
                panel.style.display = panel.style.display === 'none' ? 'block' : 'none';
            };
            dialog.querySelector('#include-attachments-picker').onchange = (e) => {
                state.includeAttachments = e.target.checked;
                saveDraft();
            };
            dialog.querySelector('#batch-size-input').onchange = (e) => {
                state.batchSize = Math.max(1, Number(e.target.value) || 50);
                saveDraft();
            };
            dialog.querySelector('#refresh-list-btn').onclick = () => { startLoad(); };
            dialog.querySelector('#failed-sources-btn').onclick = () => {
                const panel = dialog.querySelector('#failed-sources');
                if (panel.style.display === 'none') {
                    renderFailedSources();
                    panel.style.display = 'block';
                } else {
                    panel.style.display = 'none';
                }
            };
            dialog.querySelector('#failed-sources').addEventListener('click', (e) => {
                const retryKey = e.target?.dataset?.retryKey;
                if (retryKey) retrySource(retryKey);
            });
            dialog.querySelector('#clear-selection-btn').onclick = () => {
                if (state.selected.size === 0) return;
                if (!confirm(`确定清空全部已选择的 ${state.selected.size} 条聊天？`)) return;
                state.selected.clear();
                saveDraft();
                renderTree();
                renderList();
            };
            dialog.querySelector('#picker-close-x').onclick = () => requestClose();
            dialog.querySelector('#cancel-btn').onclick = () => requestClose();
            dialog.querySelector('#export-selected-btn').onclick = async () => {
                if (state.selected.size === 0) return;
                const selectedList = state.list.filter(item => state.selected.has(item.id));
                const batchSize = Math.max(1, Number(state.batchSize) || 50);
                const started = await startSelectiveExportProcess('unified', null, selectedList, state.includeAttachments, batchSize);
                if (started === false) return; // 用户在覆盖确认中取消：保留草稿与弹窗
                clearDraft(); // 选择已转为正式导出任务（由现有逻辑创建），草稿不再需要
                closeDialog();
            };
        };

        // 文件夹显示名（整组操作提示用）
        const row2Label = (folder) => {
            if (!folder || folder.type === 'all') return '全部聊天';
            if (folder.type === 'chat') return '聊天';
            if (folder.type === 'project') return folder.projectName || '项目';
            if (folder.type === 'team') {
                if (!folder.teamId) return '团队';
                const t = state.list.find(i => i.workspace?.type === 'team' && i.workspace.id === folder.teamId);
                return t?.workspace?.name || '团队';
            }
            return '全部聊天';
        };

        renderBase();
        overlay.appendChild(dialog);
        document.body.appendChild(overlay);
        // 点击遮罩不关闭、不清空选择；Esc 走 requestClose（有选择时需确认）
        document.addEventListener('keydown', onKeyDown, true);

        // 恢复上次未完成的勾选草稿（直接恢复，不增加恢复页面）
        const draft = loadDraft();
        if (draft) {
            draft.selectedIds.forEach(id => { if (typeof id === 'string') state.selected.add(id); });
            state.includeAttachments = Boolean(draft.includeAttachments);
            state.batchSize = Math.max(1, Number(draft.batchSize) || 50);
            const attachInput = dialog.querySelector('#include-attachments-picker');
            if (attachInput) attachInput.checked = state.includeAttachments;
            const batchInput = dialog.querySelector('#batch-size-input');
            if (batchInput) batchInput.value = String(state.batchSize);
        }

        // 打开即用缓存：完整缓存零网络；部分缓存先显示、再后台继续缺失项目；无缓存才完整加载
        // 旧 key（all / all_v2 / all_v3）保存的是旧模型缓存（假团队 / gizmo_id 误归项目 / spaceType 单字段），显式作废
        try { localStorage.removeItem(convListCacheKey('unified', 'all')); } catch (_) {}
        try { localStorage.removeItem(convListCacheKey('unified', 'all_v2')); } catch (_) {}
        try { localStorage.removeItem(convListCacheKey('unified', 'all_v3')); } catch (_) {}
        const cachedList = loadConvListCache('unified', 'all_v4');
        if (cachedList) {
            state.list = cachedList.list;
            state.cacheSavedAt = cachedList.savedAt;
            state.catalogComplete = Boolean(cachedList.catalogComplete);
            // 恢复权威项目目录（含 0 条聊天的项目）与每个项目的索引完成状态
            state.projects = Array.isArray(cachedList.projects)
                ? cachedList.projects.map(p => ({ id: p.id, title: p.title }))
                : [];
            const indexedIds = new Set((cachedList.projects || []).filter(p => p.indexed).map(p => p.id));
            state.projects.forEach(p => state.projectStatus.set(p.id, {
                status: indexedIds.has(p.id) ? 'done' : 'loading', count: 0, error: null
            }));
            let chatCount = 0;
            let projectCount = 0;
            let teamCount = 0;
            cachedList.list.forEach(i => {
                if (i.location?.type === 'project') projectCount++; else chatCount++;
                if (i.workspace?.type === 'team') teamCount++;
            });
            console.info(`[Classification] cached counts: chat=${chatCount} project=${projectCount} teamWorkspace=${teamCount} total=${cachedList.list.length} catalogComplete=${state.catalogComplete}`);
            const indexComplete = state.catalogComplete && state.projects.every(p => indexedIds.has(p.id));
            state.loading = false; // 列表先可显示和选择
            applyFilters();
            renderTree();
            renderList();
            if (!indexComplete) {
                // 部分缓存：后台继续缺失项目，不把部分结果当成完整结果
                resumeFromCache(cachedList, indexedIds);
            }
        } else {
            startLoad();
        }
    }

    /**
     * 入口：打开导出功能 = 直接进入统一聊天选择页（个人/项目/团队在同一列表中筛选）
     */
    function showExportDialog(options = {}) {
        console.info('[ChatGPT Exporter] Opening unified conversation picker');
        showConversationPicker({ includeAttachments: Boolean(options.includeAttachments) });
    }


    window.ChatGPTExporter = window.ChatGPTExporter || {};
    const previousRuntimeVersion = document.documentElement.getAttribute('data-chatgpt-exporter-version');
    if (previousRuntimeVersion !== ATTACHMENT_EXPORT_VERSION) {
        document.getElementById('export-dialog-overlay')?.remove();
    }
    Object.assign(window.ChatGPTExporter, {
        version: ATTACHMENT_EXPORT_VERSION,
        showDialog: showExportDialog,
        startManualExport: (mode = 'personal', workspaceId = null) => {
            if (mode === 'project') {
                return startProjectSpaceExportProcess(workspaceId);
            }
            return startExportProcess(mode, workspaceId);
        },
        startScheduledExport
    });

    document.documentElement.setAttribute('data-chatgpt-exporter-ready', '1');
    document.documentElement.setAttribute('data-chatgpt-exporter-version', ATTACHMENT_EXPORT_VERSION);
    const runtimeButton = document.getElementById('gpt-rescue-btn');
    if (runtimeButton) {
        runtimeButton.onclick = showExportDialog;
        if (!runtimeButton.disabled) runtimeButton.textContent = EXPORT_BUTTON_LABEL;
        runtimeButton.dataset.exporterVersion = ATTACHMENT_EXPORT_VERSION;
        runtimeButton.title = `ChatGPT Exporter v${ATTACHMENT_EXPORT_VERSION}`;
    }
    console.info('[ChatGPT Exporter] recovery-stable-v1 ready');
    window.dispatchEvent(new CustomEvent('CHATGPT_EXPORTER_READY'));

    window.addEventListener('message', (event) => {
        if (event.source !== window) return;
        const data = event.data || {};
        if (data?.type !== 'CHATGPT_EXPORTER_COMMAND') return;
        const api = window.ChatGPTExporter;
        if (!api) return;
        try {
            switch (data.action) {
                case 'START_SCHEDULED_EXPORT':
                    api.startScheduledExport(data.payload || {});
                    break;
                case 'OPEN_DIALOG':
                    api.showDialog();
                    break;
                case 'START_MANUAL_EXPORT':
                    api.startManualExport(data.payload?.mode, data.payload?.workspaceId);
                    break;
                default:
                    console.warn('[ChatGPT Exporter] 未知命令:', data.action);
            }
        } catch (err) {
            console.error('[ChatGPT Exporter] 处理命令失败:', err);
        }
    });

})();
