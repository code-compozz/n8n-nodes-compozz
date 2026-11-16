import type {
	IWebhookFunctions,
	IWebhookResponseData,
	INodeType,
	INodeTypeDescription,
	IDataObject,
	IHttpRequestOptions,
	INode,
} from 'n8n-workflow';
import { NodeConnectionTypes, NodeApiError } from 'n8n-workflow';
import { acceptedEventIds, getAccessToken } from './utils';

export class CompozzWebhookTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Compozz Webhook Trigger',
		name: 'compozzWebhookTrigger',
		icon: { light: 'file:compozz.svg', dark: 'file:compozz.dark.svg' },
		group: ['trigger'],
		version: 1,
		subtitle: 'Triggered by a Compozz webhook, field button or object action',
		description:
			'Triggers the workflow when Compozz calls it: a webhook (record created, updated or deleted), a field button or an object action using POST. The signature is checked by Compozz, without copying the secret.',
		usableAsTool: undefined,
		defaults: {
			name: 'Compozz Webhook',
		},
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		webhooks: [
			{
				name: 'default',
				httpMethod: 'POST',
				// Through « Respond to Webhook » unless « Respond » says otherwise: the
				// triggers created before the option have no value, hence its default
				responseMode: '={{$parameter["responseMode"]}}',
				// With the last node: the JSON of its first item, an object whose
				// `message` Compozz shows after a button or an action
				responseData: 'firstEntryJson',
				path: '={{ $parameter["tenantId"] ? `compozz-webhook-${$parameter["tenantId"]}` : "compozz-webhook" }}',
			},
		],
		credentials: [
			{
				name: 'compozzApi',
				required: true,
			},
		],
		properties: [
			{
				displayName: 'Tenant ID',
				name: 'tenantId',
				type: 'string',
				required: true,
				default: '',
				description: 'Your Compozz tenant ID (used to generate unique webhook URL)',
			},
			{
				displayName: 'Respond',
				name: 'responseMode',
				type: 'options',
				options: [
					{
						name: "Using 'Respond to Webhook' Node",
						value: 'responseNode',
						description: 'Response defined in that node',
					},
					{
						name: 'When Last Node Finishes',
						value: 'lastNode',
						description: 'Returns the JSON of the first item of the last-executed node',
					},
				],
				default: 'responseNode',
				description: 'When and how to respond to Compozz',
			},
			{
				displayName:
					"Insert a 'Respond to Webhook' node to respond. A recent version of that node (1.1 or later) refuses to run after this trigger (« No Webhook node found in the workflow »): choose « When Last Node Finishes » instead.",
				name: 'responseNodeNotice',
				type: 'notice',
				displayOptions: {
					show: {
						responseMode: ['responseNode'],
					},
				},
				default: '',
			},
		],
	};

	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		const req = this.getRequestObject();
		const headers = req.headers as IDataObject;
		const body = req.body as IDataObject;

		// Extract webhook headers (n8n converts headers to lowercase)
		const signature =
			(headers['x-compozz-signature'] as string) || (headers['X-Compozz-Signature'] as string);
		const tenantId =
			(headers['x-compozz-tenant'] as string) || (headers['X-Compozz-Tenant'] as string);
		const action =
			(headers['x-compozz-action'] as string) || (headers['X-Compozz-Action'] as string);
		const eventId =
			(headers['x-compozz-event-id'] as string) || (headers['X-Compozz-Event-ID'] as string);
		const timestamp =
			(headers['x-compozz-timestamp'] as string) || (headers['X-Compozz-Timestamp'] as string);
		// Version 2 of the signature: it also covers the time of the call and its ID
		const signatureV2 =
			(headers['x-compozz-signature-v2'] as string) || (headers['X-Compozz-Signature-V2'] as string);
		// What made the call: record-event, field-button or object-action
		const source = (headers['x-compozz-source'] as string) || (headers['X-Compozz-Source'] as string);
		const actionKey =
			(headers['x-compozz-action-key'] as string) || (headers['X-Compozz-Action-Key'] as string);

		// Validate signature (obligatory)
		try {
			const credentials = await this.getCredentials('compozzApi');
			if (!credentials) {
				throw rejectedCall(this.getNode(), 'Compozz API credentials are required', 401);
			}

			const baseUrl = ((credentials.baseUrl as string) || 'https://app.compozz.com').replace(/\/$/, '');

			// Get access token
			let accessToken: string;
			try {
				accessToken = await getAccessToken(
					this.getNode(),
					this.helpers,
					baseUrl,
					credentials,
					true, // Use cache to reuse token (same as Compozz node)
					true, // Use NodeApiError
				);
			} catch (error: unknown) {
				// If getAccessToken fails, it's likely a credentials issue
				const errorMessage =
					error instanceof Error ? error.message : 'Please check your credentials';
				throw rejectedCall(this.getNode(), `Failed to authenticate with Compozz API: ${errorMessage}`, 401);
			}

			// Validate signature
			// Use raw body bytes to preserve the exact bytes that were signed by compozz-data.
			// JSON.stringify(req.body) would differ from the original: Go escapes <, >, & as
			// \u003c etc., and other subtle differences. rawBody has the untouched original bytes.
			const rawBodyString = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(body);
			const validation = await validateSignatureCall.call(this, baseUrl, accessToken, {
				signature: signature || '',
				signatureV2: signatureV2 || '',
				timestamp: timestamp || '',
				eventId: eventId || '',
				payload: rawBodyString,
				tenantId: tenantId || '',
			});

			if (!validation.valid) {
				const reason =
					validation.reason === 'expired'
						? 'Expired webhook call: sent more than 5 minutes ago (replayed call?)'
						: 'Invalid webhook signature';
				throw rejectedCall(this.getNode(), reason, 401);
			}

			// A call signed with the version 2 is accepted once by the node: its ID is
			// remembered for 10 minutes, twice the time a signature stays valid
			if (signatureV2 && eventId) {
				const scope = `${this.getWorkflow().id ?? ''}/${this.getNode().id}`;
				if (!acceptedEventIds.remember(scope, eventId, Date.now())) {
					throw rejectedCall(this.getNode(), 'Webhook call already received (replayed call)', 409);
				}
			}

			// Verify tenant ID isolation: ensure received tenantId matches configured tenantId
			const configuredTenantId = this.getNodeParameter('tenantId', 0) as string;
			const receivedTenantId = tenantId || '';

			if (receivedTenantId !== configuredTenantId) {
				throw rejectedCall(this.getNode(), 'Tenant ID mismatch: webhook tenant does not match configured tenant', 403);
			}
		} catch (error) {
			// If it's already a NodeApiError, rethrow it
			if (error instanceof NodeApiError) {
				throw error;
			}
			// Otherwise, create a new error
			throw rejectedCall(this.getNode(), `Signature validation failed: ${error.message}`, 500);
		}

		// Return webhook data
		return {
			workflowData: [
				[
					{
						json: {
							...body,
							_headers: {
								signature,
								tenantId,
								action,
								eventId,
								timestamp,
								source,
								actionKey,
							},
						},
					},
				],
			],
		};
	}
}


/**
 * Error refusing a call. NodeApiError expects its HTTP code as a string in its
 * options: given as a number in the error response, its constructor crashes
 * ("this.httpCode.charAt is not a function") and the reason is lost.
 */
function rejectedCall(node: INode, message: string, httpCode: number): NodeApiError {
	return new NodeApiError(node, {}, { message, httpCode: String(httpCode) });
}

/**
 * Validate webhook signature using the validation endpoint
 */
interface SignedCall {
	signature: string;
	signatureV2: string;
	timestamp: string;
	eventId: string;
	// Raw JSON body of the call, as signed by Compozz
	payload: string;
	tenantId: string;
}

interface SignatureValidation {
	valid: boolean;
	// Why the signature is refused: 'signature' or 'expired'
	reason?: string;
}

async function validateSignatureCall(
	this: IWebhookFunctions,
	baseUrl: string,
	accessToken: string,
	call: SignedCall,
): Promise<SignatureValidation> {
	// Send payload as raw JSON string to preserve exact bytes from compozz-data
	// Construct the request body manually to embed payload as raw JSON (not parsed object)
	// Go's json.RawMessage will preserve the exact bytes when deserializing
	const requestBody =
		`{"signature":${JSON.stringify(call.signature)},"signatureV2":${JSON.stringify(call.signatureV2)},` +
		`"timestamp":${JSON.stringify(call.timestamp)},"eventId":${JSON.stringify(call.eventId)},` +
		`"payload":${call.payload},"tenantId":${JSON.stringify(call.tenantId)}}`;

	const options: IHttpRequestOptions = {
		method: 'POST',
		url: `${baseUrl}/admin/webhook/validate`,
		headers: {
			Authorization: `Bearer ${accessToken}`,
			'Content-Type': 'application/json',
		},
		body: requestBody,
		json: false, // Send as raw string, not parsed JSON
	};

	try {
		const responseRaw = await this.helpers.httpRequest(options);
		// When json: false, httpRequest returns a raw string — parse it manually
		const response: IDataObject =
			typeof responseRaw === 'string' ? (JSON.parse(responseRaw) as IDataObject) : responseRaw;
		return { valid: response.valid === true, reason: response.reason as string | undefined };
	} catch (error: unknown) {
		// If it's an authorization error (401), propagate it so we can see the real issue
		const errorObj = error as IDataObject;
		const statusCode = errorObj.statusCode || errorObj.httpCode;
		
		// Extract detailed error information
		let errorMessage = 'Invalid credentials';
		let errorDetails: string | undefined;
		
		if (errorObj.response) {
			const rawResponse = errorObj.response as IDataObject;
			// n8n/axios HTTP errors put the actual response body under `.data` (or `.body`),
			// while `.response` itself carries circular low-level internals (request -> socket
			// -> agent). Read and serialize the body only, never the raw response object —
			// otherwise JSON.stringify throws "Converting circular structure to JSON" and masks
			// the real validation error (e.g. a 403 tenant mismatch) behind a confusing crash.
			const responseBody = (rawResponse.data ?? rawResponse.body ?? rawResponse) as IDataObject;
			if (responseBody.message && typeof responseBody.message === 'string') {
				errorMessage = responseBody.message;
			} else if (responseBody.error && typeof responseBody.error === 'string') {
				errorMessage = responseBody.error;
			}
			errorDetails = safeStringify(responseBody);
		} else if (errorObj.message && typeof errorObj.message === 'string') {
			errorMessage = errorObj.message;
		}
		
		if (statusCode === 401 || statusCode === 403) {
			const fullMessage = errorDetails
				? `Authorization failed - please check your credentials and ensure your account has admin permissions. API response: ${errorDetails}`
				: `Authorization failed - please check your credentials and ensure your account has admin permissions: ${errorMessage}`;
			
			throw rejectedCall(this.getNode(), fullMessage, Number(statusCode));
		} else if (statusCode && statusCode !== 200) {
			throw rejectedCall(this.getNode(), `Webhook validation failed (HTTP ${statusCode}): ${errorDetails || errorMessage}`, Number(statusCode));
		}
		// For other errors (network, etc.), the signature is considered invalid
		return { valid: false, reason: 'signature' };
	}
}

/**
 * JSON.stringify variant that is resilient to circular references.
 *
 * n8n/axios HTTP errors expose low-level objects (Agent, Socket, ClientRequest)
 * that reference each other in a cycle. A plain JSON.stringify on them throws
 * "Converting circular structure to JSON", which previously bubbled up and masked
 * the real validation error behind a 500 crash. This keeps serialization safe.
 */
function safeStringify(value: unknown): string {
	const seen = new WeakSet<object>();
	return JSON.stringify(value, (_key, val) => {
		if (typeof val === 'object' && val !== null) {
			if (seen.has(val)) {
				return '[Circular]';
			}
			seen.add(val);
		}
		return val;
	});
}
