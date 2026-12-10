const ALLOWED_KERNEL_ROUTES = [
	{ methods: ["GET"], pattern: /^\/v1\/health$/ },
	{ methods: ["GET"], pattern: /^\/v1\/registry$/ },
	{ methods: ["GET"], pattern: /^\/v1\/runtime\/settings$/ },
	{ methods: ["POST"], pattern: /^\/v1\/registry\/members$/ },
	{ methods: ["DELETE"], pattern: /^\/v1\/registry\/members\/[A-Za-z0-9._-]+$/ },
	{ methods: ["GET"], pattern: /^\/v1\/registry\/presets\/export(?:\?format=(?:json|yaml))?$/ },
	{ methods: ["POST"], pattern: /^\/v1\/registry\/(?:presets\/import|reset|cli-check)$/ },
	{ methods: ["GET", "POST"], pattern: /^\/v1\/workspaces$/ },
	{ methods: ["GET"], pattern: /^\/v1\/workspaces\/[A-Za-z0-9._-]+\/buildings$/ },
	{ methods: ["GET"], pattern: /^\/v1\/workspaces\/[A-Za-z0-9._-]+\/approval-rules$/ },
	{ methods: ["GET"], pattern: /^\/v1\/workspaces\/[A-Za-z0-9._-]+\/temp-artifacts$/ },
	{ methods: ["POST"], pattern: /^\/v1\/workspaces\/[A-Za-z0-9._-]+\/temp-artifacts\/clean$/ },
	{ methods: ["GET"], pattern: /^\/v1\/workspaces\/[A-Za-z0-9._-]+\/ecosystem$/ },
	{ methods: ["POST"], pattern: /^\/v1\/workspaces\/[A-Za-z0-9._-]+\/ecosystem\/(?:import|trust|override)$/ },
	{
		methods: ["DELETE"],
		pattern: /^\/v1\/workspaces\/[A-Za-z0-9._-]+\/ecosystem\/trust\?resourceKind=(?:mcp_server|hook|command)&resourceId=[^\r\n&#]+$/,
	},
	{ methods: ["DELETE"], pattern: /^\/v1\/workspaces\/[A-Za-z0-9._-]+\/ecosystem\/bundles\/[A-Za-z0-9._-]+$/ },
	{ methods: ["DELETE"], pattern: /^\/v1\/approval-rules\/[A-Za-z0-9._-]+$/ },
	{ methods: ["DELETE"], pattern: /^\/v1\/workspaces\/[A-Za-z0-9._-]+$/ },
	{
		methods: ["GET"],
		pattern: /^\/v1\/threads(?:\?(?:(?:workspaceId=[A-Za-z0-9._%-]+|includeArchived=[01])(?:&(?:workspaceId=[A-Za-z0-9._%-]+|includeArchived=[01]))*))?$/,
	},
	{ methods: ["POST"], pattern: /^\/v1\/threads$/ },
	{ methods: ["GET"], pattern: /^\/v1\/threads\/trash(?:\?workspaceId=[A-Za-z0-9._%-]+)?$/ },
	{ methods: ["POST"], pattern: /^\/v1\/threads\/trash\/[A-Za-z0-9._-]+\/restore$/ },
	{
		methods: ["GET"],
		pattern: /^\/v1\/threads\/audit(?:\?(?:(?:workspaceId=[A-Za-z0-9._%-]+|limit=\d+)(?:&(?:workspaceId=[A-Za-z0-9._%-]+|limit=\d+))*))?$/,
	},
	{ methods: ["POST"], pattern: /^\/v1\/threads\/batch-delete$/ },
	{ methods: ["GET", "DELETE"], pattern: /^\/v1\/threads\/[A-Za-z0-9._-]+$/ },
	{ methods: ["GET", "POST"], pattern: /^\/v1\/conversations(?:\?workspaceId=[A-Za-z0-9._%-]+)?$/ },
	{ methods: ["GET"], pattern: /^\/v1\/conversations\/[A-Za-z0-9._-]+$/ },
	{ methods: ["GET"], pattern: /^\/v1\/(?:conversations|threads)\/[A-Za-z0-9._-]+\/red-blue$/ },
	{
		methods: ["POST"],
		pattern: /^\/v1\/(?:conversations|threads)\/[A-Za-z0-9._-]+\/red-blue\/(?:toggle|start|recheck|cancel|accept)$/,
	},
	{
		methods: ["POST"],
		pattern: /^\/v1\/conversations\/[A-Za-z0-9._-]+\/(?:turns|bind-workspace|apply)$/,
	},
	{
		methods: ["POST"],
		pattern: /^\/v1\/threads\/[A-Za-z0-9._-]+\/(?:config|bind-workspace|turns|abort|compact|apply|discard|rewind|archive|unarchive|preview\/(?:start|stop))$/,
	},
	{ methods: ["GET"], pattern: /^\/v1\/threads\/[A-Za-z0-9._-]+\/(?:files|diff|checkpoints)$/ },
	{
		methods: ["GET"],
		pattern: /^\/v1\/threads\/[A-Za-z0-9._-]+\/artifacts(?:\?scope=(?:turn|session)(?:&turnId=[A-Za-z0-9._%-]+)?)?$/,
	},
	{
		methods: ["GET"],
		pattern: /^\/v1\/threads\/[A-Za-z0-9._-]+\/checkpoints\/[A-Za-z0-9._-]+\/rewind-preview$/,
	},
	{ methods: ["GET"], pattern: /^\/v1\/threads\/[A-Za-z0-9._-]+\/files\/content\?path=.+$/ },
	{
		methods: ["POST"],
		pattern: /^\/v1\/threads\/[A-Za-z0-9._-]+\/approvals\/[A-Za-z0-9._-]+$/,
	},
	{
		methods: ["POST"],
		pattern: /^\/v1\/(?:threads|conversations)\/[A-Za-z0-9._-]+\/questions\/[A-Za-z0-9._-]+$/,
	},
	{ methods: ["POST"], pattern: /^\/v1\/threads\/[A-Za-z0-9._-]+\/rewind-conflicts\/[A-Za-z0-9._-]+\/resolve$/ },
	{ methods: ["GET", "POST"], pattern: /^\/v1\/campaigns(?:\?workspaceId=[A-Za-z0-9._%-]+)?$/ },
	{ methods: ["GET", "DELETE"], pattern: /^\/v1\/campaigns\/[A-Za-z0-9._-]+$/ },
	{
		methods: ["POST"],
		pattern: /^\/v1\/campaigns\/[A-Za-z0-9._-]+\/(?:start|actions|apply|verify|turns|preview\/(?:start|stop))$/,
	},
	{
		methods: ["POST"],
		pattern: /^\/v1\/campaigns\/[A-Za-z0-9._-]+\/turns\/[A-Za-z0-9._-]+\/confirm$/,
	},
	{ methods: ["GET"], pattern: /^\/v1\/campaigns\/[A-Za-z0-9._-]+\/(?:files|decisions|findings)$/ },
	{ methods: ["GET"], pattern: /^\/v1\/campaigns\/[A-Za-z0-9._-]+\/diff(?:\?.*)?$/ },
	{ methods: ["GET"], pattern: /^\/v1\/campaigns\/[A-Za-z0-9._-]+\/files\/content\?path=.+$/ },
	{ methods: ["GET"], pattern: /^\/v1\/campaigns\/[A-Za-z0-9._-]+\/logs\?stream=.+$/ },
	{ methods: ["GET"], pattern: /^\/v1\/campaigns\/[A-Za-z0-9._-]+\/comparison\?threadId=[A-Za-z0-9._%-]+$/ },
	{ methods: ["POST"], pattern: /^\/v1\/campaigns\/[A-Za-z0-9._-]+\/decisions\/[A-Za-z0-9._-]+$/ },
	{ methods: ["GET"], pattern: /^\/v1\/campaigns\/[A-Za-z0-9._-]+\/mount-revisions$/ },
	{
		methods: ["POST"],
		pattern: /^\/v1\/campaigns\/[A-Za-z0-9._-]+\/mount-conflicts\/[A-Za-z0-9._-]+\/resolve$/,
	},
];

function isAllowedKernelRoute(method, reqPath) {
	if (!reqPath || reqPath.includes("\\") || !reqPath.startsWith("/v1/")) {
		return false;
	}
	let decoded = reqPath;
	try {
		decoded = decodeURIComponent(reqPath);
	} catch {
		return false;
	}
	if (reqPath.includes("..") || decoded.includes("..") || decoded.includes("\\")) {
		return false;
	}
	if (reqPath.startsWith("/v1/providers/keys")) {
		return false;
	}
	return ALLOWED_KERNEL_ROUTES.some((rule) => rule.methods.includes(method) && rule.pattern.test(reqPath));
}

module.exports = {
	ALLOWED_KERNEL_ROUTES,
	isAllowedKernelRoute,
};
