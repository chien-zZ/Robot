export const campaign = Object.freeze({ id: '00F-3E', maxUsdMicros: 5_000_000, maxPosts: 48, maxPilotPosts: 4 });

if (import.meta.main) {
  const { id, ...limits } = campaign;
  console.log(JSON.stringify({
    campaign: id,
    status: 'blocked',
    requests: 0,
    limits,
    blockers: [
      'dedicated-credential-unverified',
      'authoritative-pricing-unverified',
      'dedicated-quota-unverified',
      'pilot-unverified',
      'offline-only',
    ],
  }, null, 2));
  process.exitCode = 1;
}
