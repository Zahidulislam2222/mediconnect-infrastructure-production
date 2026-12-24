export function connectionSettings(environment = process.env) {
  const region = environment.AWS_REGION?.trim();
  const table = environment.TABLE_CHAT_CONNECTIONS?.trim();
  const lifetimeSeconds = Number(environment.WS_CONNECTION_ROW_SECONDS);
  // The gateway ends every connection after two hours; a row must outlive its connection, but not by more than a day.
  if (!region || !table || !Number.isSafeInteger(lifetimeSeconds) || lifetimeSeconds < 7200 || lifetimeSeconds > 86400) {
    throw new Error('WS_CONNECTION_CONFIGURATION_REQUIRED');
  }
  return { region, table, lifetimeSeconds };
}
