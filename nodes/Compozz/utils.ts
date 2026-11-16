import type { IDataObject, IHttpRequestOptions, INode } from 'n8n-workflow';
import { NodeApiError, NodeOperationError } from 'n8n-workflow';

// Token cache to avoid re-authenticating for each item
interface TokenCache {
	token: string;
	expiresAt: number;
}

const REFRESH_TOKEN_INTERVAL = 5 * 60 * 1000; // 5 minutes
const tokenCache = new Map<string, TokenCache>();

interface HttpRequestHelper {
	httpRequest(options: IHttpRequestOptions): Promise<IDataObject>;
}

/**
 * Get access token with caching
 * Works with both IExecuteFunctions and IWebhookFunctions
 */
export async function getAccessToken(
	node: INode,
	helpers: HttpRequestHelper,
	baseUrl: string,
	credentials: IDataObject,
	useCache: boolean = true,
	useNodeApiError: boolean = false,
): Promise<string> {
	const cacheKey = `${credentials.username}@${baseUrl}`;

	// Return cached token if still valid (with 1 minute buffer)
	if (useCache) {
		const cached = tokenCache.get(cacheKey);
		if (cached && cached.expiresAt > Date.now() + 60000) {
			return cached.token;
		}
	}

	// Fetch new token
	const options: IHttpRequestOptions = {
		method: 'POST',
		url: `${baseUrl}/auth/login`,
		headers: {
			'Content-Type': 'application/json',
			Accept: 'application/json',
		},
		body: {
			username: credentials.username,
			password: credentials.password,
		},
		json: true,
	};

	const response = await helpers.httpRequest(options);

	if (!response.access_token) {
		if (useNodeApiError) {
			throw new NodeApiError(node, {
				message: 'Failed to obtain access token from Compozz API',
			});
		} else {
			throw new NodeOperationError(node, 'Failed to obtain access token from Compozz API');
		}
	}

	const accessToken = response.access_token as string;

	// Cache token for 5 minutes (assuming 1 hour expiry)
	if (useCache) {
		tokenCache.set(cacheKey, {
			token: accessToken,
			expiresAt: Date.now() + REFRESH_TOKEN_INTERVAL,
		});
	}

	return accessToken;
}

// How long the ID of an accepted call is remembered: twice the 5 minutes during
// which Compozz accepts its signature
const EVENT_ID_MEMORY = 10 * 60 * 1000;

/**
 * IDs of the signed calls accepted by the nodes, kept in the memory of the n8n
 * process. Not in the static data of the workflow: n8n saves them before sending
 * the response of the webhook, and closes it empty meanwhile when the workflow
 * answers through « Respond to Webhook ». The IDs are lost when n8n restarts,
 * and each n8n process has its own.
 */
export class EventIdMemory {
	private readonly expiries = new Map<string, number>();

	/**
	 * Remembers the ID of a call received by a node (scope), and tells whether it
	 * was new: a call already received is a replay. The same ID is new for another
	 * node, since an event of a record goes to every matching webhook with one ID.
	 * Forgotten IDs are purged at each call.
	 */
	remember(scope: string, eventId: string, now: number): boolean {
		for (const [key, expiresAt] of this.expiries) {
			if (expiresAt <= now) {
				this.expiries.delete(key);
			}
		}
		const key = `${scope}\n${eventId}`;
		if (this.expiries.has(key)) {
			return false;
		}
		this.expiries.set(key, now + EVENT_ID_MEMORY);
		return true;
	}
}

// The calls accepted by the Compozz Webhook Trigger nodes of this n8n process
export const acceptedEventIds = new EventIdMemory();
