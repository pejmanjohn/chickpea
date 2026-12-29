// Stop includes cancellation, closing the channel and bridge, then
// confirmation by the endpoint, connection and assignment respectively.
export const ACP_CANCEL_MS = 1_000;
export const ACP_CLOSE_MS = 4_000;
export const ENDPOINT_CLOSE_MS = ACP_CANCEL_MS + ACP_CLOSE_MS + 250;
export const CONNECTION_CLOSE_MS = ENDPOINT_CLOSE_MS + 250;
export const ASSIGNMENT_STOP_MS = CONNECTION_CLOSE_MS + 500;
