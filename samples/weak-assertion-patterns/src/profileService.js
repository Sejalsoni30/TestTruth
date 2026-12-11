/**
 * Sample service used to demonstrate expanded AST weak-assertion rules.
 */

function buildProfile(username, role = 'viewer') {
  if (!username || typeof username !== 'string' || !username.trim()) {
    throw new Error('Username is required');
  }

  return {
    username: username.trim().toLowerCase(),
    role,
    active: true,
    note: undefined,
    permissions: role === 'admin' ? ['read', 'write', 'delete'] : ['read'],
  };
}

function formatSummary(profile) {
  if (!profile || !profile.username) {
    throw new Error('Valid profile is required');
  }

  return `${profile.username} (${profile.role})`;
}

module.exports = {
  buildProfile,
  formatSummary,
};
