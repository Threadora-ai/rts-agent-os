const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("rtsDesktop", {
	pickWorkspaceFolder: () => ipcRenderer.invoke("rts:pick-workspace-folder"),
	pickPluginBundle: (mode) => ipcRenderer.invoke("rts:pick-plugin-bundle", mode),
	getAppInfo: () => ipcRenderer.invoke("rts:get-app-info"),
	setWindowTheme: (theme) => ipcRenderer.invoke("rts:set-window-theme", theme),
	savePreferences: (patch) => ipcRenderer.invoke("rts:save-preferences", patch),
	mutatePreferences: (operation) => ipcRenderer.invoke("rts:mutate-preferences", operation),
	openExternal: (url) => ipcRenderer.invoke("rts:open-external", url),
	openLocalFile: (pathOrPayload) => ipcRenderer.invoke("rts:open-local-file", pathOrPayload),
	revealInExplorer: (pathOrPayload) => ipcRenderer.invoke("rts:reveal-in-explorer", pathOrPayload),
	openFolder: (target) => ipcRenderer.invoke("rts:open-folder", target),
	api: (method, reqPath, body) => ipcRenderer.invoke("rts:kernel-api", { method, reqPath, body }),
	saveProviderKey: (payload) => ipcRenderer.invoke("rts:save-provider-key", payload),
	fetchProviderModels: (payload) => ipcRenderer.invoke("rts:fetch-provider-models", payload),
	deleteProviderKey: (providerId) => ipcRenderer.invoke("rts:delete-provider-key", providerId),
	getVaultSummary: () => ipcRenderer.invoke("rts:get-vault-summary"),
	resyncVaultKeys: () => ipcRenderer.invoke("rts:resync-vault-keys"),
	subscribeThread: (threadId, afterSeq) => ipcRenderer.invoke("rts:subscribe-thread", threadId, afterSeq),
	unsubscribeThread: () => ipcRenderer.invoke("rts:unsubscribe-thread"),
	onThreadEvent: (callback) => {
		const handler = (_event, payload) => {
			callback(payload);
		};
		ipcRenderer.on("rts:thread-event", handler);
		return () => {
			ipcRenderer.removeListener("rts:thread-event", handler);
		};
	},
	onThreadStreamStatus: (callback) => {
		const handler = (_event, payload) => {
			callback(payload);
		};
		ipcRenderer.on("rts:thread-stream-status", handler);
		return () => {
			ipcRenderer.removeListener("rts:thread-stream-status", handler);
		};
	},
	subscribeCampaign: (campaignId, afterSeq) => ipcRenderer.invoke("rts:subscribe-campaign", campaignId, afterSeq),
	unsubscribeCampaign: () => ipcRenderer.invoke("rts:unsubscribe-campaign"),
	onCampaignStreamStatus: (callback) => {
		const handler = (_event, payload) => {
			callback(payload);
		};
		ipcRenderer.on("rts:campaign-stream-status", handler);
		return () => {
			ipcRenderer.removeListener("rts:campaign-stream-status", handler);
		};
	},
	previewCampaignRollback: (campaignId, firstRevisionId) =>
		ipcRenderer.invoke("campaign:rollback-preview", { campaignId, firstRevisionId }),
	rollbackCampaign: (campaignId, previewId, operationId) =>
		ipcRenderer.invoke("campaign:rollback", { campaignId, previewId, operationId }),
	uploadThreadAttachment: (payload) => ipcRenderer.invoke("rts:upload-thread-attachment", payload),
	pickAndUploadThreadImages: (payload) => ipcRenderer.invoke("rts:pick-and-upload-thread-images", payload),
	getThreadAttachment: (payload) => ipcRenderer.invoke("rts:get-thread-attachment", payload),
	deleteThreadAttachment: (payload) => ipcRenderer.invoke("rts:delete-thread-attachment", payload),
	readEvidenceImage: (imagePath) => ipcRenderer.invoke("rts:read-evidence-image", imagePath),
	onCampaignEvent: (callback) => {
		const handler = (_event, payload) => {
			callback(payload);
		};
		ipcRenderer.on("rts:campaign-event", handler);
		return () => {
			ipcRenderer.removeListener("rts:campaign-event", handler);
		};
	},
	subscribeConversation: (conversationId, afterSeq) =>
		ipcRenderer.invoke("rts:subscribe-conversation", conversationId, afterSeq),
	unsubscribeConversation: () => ipcRenderer.invoke("rts:unsubscribe-conversation"),
	onConversationEvent: (callback) => {
		const handler = (_event, payload) => {
			callback(payload);
		};
		ipcRenderer.on("rts:conversation-event", handler);
		return () => {
			ipcRenderer.removeListener("rts:conversation-event", handler);
		};
	},
	onConversationStreamStatus: (callback) => {
		const handler = (_event, payload) => {
			callback(payload);
		};
		ipcRenderer.on("rts:conversation-stream-status", handler);
		return () => {
			ipcRenderer.removeListener("rts:conversation-stream-status", handler);
		};
	},
});
