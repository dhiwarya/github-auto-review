const domain = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export function viewerConfig(env: NodeJS.ProcessEnv) {
  const value = env.VIEWER_PORT?.trim();
  if (!value) return;
  const port = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('VIEWER_PORT must be a port number from 1 to 65535');
  }

  const teamDomain = env.CF_ACCESS_TEAM_DOMAIN?.trim().toLowerCase();
  const aud = env.CF_ACCESS_AUD?.trim();
  if (!teamDomain || !aud) throw new Error('VIEWER_PORT requires CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD');
  if (!domain.test(teamDomain)) throw new Error('CF_ACCESS_TEAM_DOMAIN must be a hostname without a scheme or path');

  const hosts = (env.VIEWER_HOSTS ?? '').split(',').map((host) => host.trim().toLowerCase()).filter(Boolean);
  if (!hosts.length) throw new Error('VIEWER_PORT requires at least one hostname in VIEWER_HOSTS');
  return { port, hosts, teamDomain, aud };
}
