export const externalName = id => 'mcp_' + id.replaceAll('-', '');
export const externalNamePattern = /^mcp_[a-f0-9]{32}$/u;
