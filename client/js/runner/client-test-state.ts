let clientTestModeActive = false;

export function isClientTestMode(): boolean {
    return clientTestModeActive;
}

export function setClientTestMode(active: boolean): void {
    clientTestModeActive = active;
}
