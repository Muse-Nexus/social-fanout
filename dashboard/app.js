const API_BASE = '';

function getAPIKey() {
  if (window.auth && window.auth.getSessionToken()) {
    return window.auth.getSessionToken();
  }
  
  return localStorage.getItem('sp_api_key') || '';
}

function headers() {
  const API_KEY = getAPIKey();
  if (!API_KEY) {
    throw new Error('Not authenticated. Please log in.');
  }
  return { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' };
}

const ICONS = {
  facebook: '🔵',
  instagram: '📸',
  twitter: '🐦',
  x: '🐦',
  linkedin: '💼',
  tiktok: '🎵',
  youtube: '▶️',
  pinterest: '📌',
  threads: '🧵',
  discord: '💬',
  bluesky: '🦋',
};

async function fetchJson(path) {
  const response = await fetch(`${API_BASE}${path}`, { headers: headers() });
  const data = await response.json();

  return data;
}

function emptyState(icon, message) {
  return `<div class="empty-state"><div class="icon">${icon}</div><p>${message}</p></div>`;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function renderError(container, error) {
  container.innerHTML = emptyState('⚠️', escapeHtml(error.message));
}

async function loadOverview() {
  const statAccounts = document.getElementById('stat-accounts');
  const statJobs = document.getElementById('stat-jobs');
  const statPosts = document.getElementById('stat-posts');
  if (!statAccounts) return;

  try {
    const [accountsData, jobsData, postsData] = await Promise.all([
      fetchJson('/v1/accounts'),
      fetchJson('/v1/jobs'),
      fetchJson('/v1/posts'),
    ]);
    const accounts = accountsData.accounts || [];
    const jobs = jobsData.jobs || [];
    const posts = postsData.posts || [];

    statAccounts.innerHTML = `<div class="value">${accounts.length}</div><div class="label">Connected Accounts</div>`;
    if (statJobs) statJobs.innerHTML = `<div class="value">${jobs.length}</div><div class="label">Jobs Today</div>`;
    if (statPosts) statPosts.innerHTML = `<div class="value">${posts.length}</div><div class="label">Posts This Week</div>`;

    const recentJobs = document.getElementById('recent-jobs');
    if (recentJobs) {
      recentJobs.innerHTML = `<h2>Recent Jobs</h2>${jobs.length ? renderJobsTable(jobs) : emptyState('📭', 'No jobs yet.')}`;
    }
  } catch (error) {
    statAccounts.innerHTML = `<div class="value">—</div><div class="label">Connected Accounts</div>`;
    if (statJobs) statJobs.innerHTML = `<div class="value">—</div><div class="label">Jobs Today</div>`;
    if (statPosts) statPosts.innerHTML = `<div class="value">—</div><div class="label">Posts This Week</div>`;
  }
}

function renderChannelsTable(channels) {
  return `<table><thead><tr><th>Platform</th><th>Channel</th><th>ID</th><th>Status</th></tr></thead><tbody>${channels
    .map((channel) => `<tr><td>${ICONS[channel.platform] || '🌐'} ${escapeHtml(channel.platform)}</td><td>${escapeHtml(channel.displayName || '—')}</td><td><code style="font-size:12px">${escapeHtml(channel.id)}</code></td><td><span class="badge badge-green">${escapeHtml(channel.status)}</span></td></tr>`)
    .join('')}</tbody></table>`;
}

async function loadChannels() {
  const container = document.getElementById('channels-list');
  if (!container) return;

  try {
    const data = await fetchJson('/dashboard/api/channels');
    const channels = data.channels || [];
    container.innerHTML = channels.length ? renderChannelsTable(channels) : emptyState('📡', 'No channels yet. Connect accounts in the Connections tab first.');
  } catch (error) {
    renderError(container, error);
  }
}

function renderPostsTable(posts) {
  return `<table><thead><tr><th>Status</th><th>Platform</th><th>Text</th><th>Created</th><th>Job</th></tr></thead><tbody>${posts
    .map((post) => `<tr><td><span class="badge">${escapeHtml(post.status || 'unknown')}</span></td><td>${ICONS[post.platform] || '🌐'} ${escapeHtml(post.platform || '—')}</td><td>${escapeHtml(post.text || '—')}</td><td>${escapeHtml(post.createdAt || '—')}</td><td><code style="font-size:12px">${escapeHtml(post.jobId || '—')}</code></td></tr>`)
    .join('')}</tbody></table>`;
}

async function loadPosts() {
  const container = document.getElementById('posts-history');
  if (!container) return;

  try {
    const data = await fetchJson('/dashboard/api/posts');
    const posts = data.posts || [];
    container.innerHTML = posts.length ? renderPostsTable(posts) : emptyState('📝', data.message || 'No post history yet. Publish a post to see it here.');
  } catch (error) {
    renderError(container, error);
  }
}

function renderJobsTable(jobs) {
  return `<table><thead><tr><th>ID</th><th>Status</th><th>Target</th><th>Created</th></tr></thead><tbody>${jobs
    .map((job) => `<tr><td><code style="font-size:12px">${escapeHtml(job.id || '—')}</code></td><td><span class="badge">${escapeHtml(job.status || 'unknown')}</span></td><td>${escapeHtml(job.target || job.platform || '—')}</td><td>${escapeHtml(job.createdAt || job.created_at || '—')}</td></tr>`)
    .join('')}</tbody></table>`;
}

async function loadJobs() {
  const container = document.getElementById('jobs-list');
  if (!container) return;

  try {
    const data = await fetchJson('/dashboard/api/jobs');
    const jobs = data.jobs || [];
    container.innerHTML = jobs.length ? renderJobsTable(jobs) : emptyState('⚙️', data.message || 'No jobs yet. Jobs appear after publishing.');
  } catch (error) {
    renderError(container, error);
  }
}

async function loadWebhooks() {
  const container = document.getElementById('webhooks-list');
  const events = document.getElementById('supported-events');
  if (!container && !events) return;

  try {
    const data = await fetchJson('/dashboard/api/webhooks');
    const webhooks = data.webhooks || [];
    const supportedEvents = data.supportedEvents || [];

    if (events) {
      events.innerHTML = supportedEvents.map((event) => `<span class="badge">${escapeHtml(event)}</span>`).join(' ');
    }

    if (container) {
      container.innerHTML = webhooks.length
        ? `<table><thead><tr><th>URL</th><th>Events</th><th>Status</th></tr></thead><tbody>${webhooks.map((webhook) => `<tr><td>${escapeHtml(webhook.url)}</td><td>${escapeHtml((webhook.events || []).join(', '))}</td><td><span class="badge badge-green">${escapeHtml(webhook.status || 'active')}</span></td></tr>`).join('')}</tbody></table>`
        : emptyState('🔔', data.message || 'No webhooks registered.');
    }
  } catch (error) {
    if (container) renderError(container, error);
  }
}

async function loadLogs() {
  const container = document.getElementById('logs-list');
  if (!container) return;

  try {
    const data = await fetchJson('/dashboard/api/logs');
    const logs = data.logs || [];
    container.innerHTML = logs.length
      ? `<table><thead><tr><th>Time</th><th>Level</th><th>Message</th></tr></thead><tbody>${logs.map((log) => `<tr><td>${escapeHtml(log.ts)}</td><td><span class="badge">${escapeHtml(log.level)}</span></td><td>${escapeHtml(log.message)}</td></tr>`).join('')}</tbody></table>`
      : emptyState('📋', 'No logs yet.');
  } catch (error) {
    renderError(container, error);
  }
}

async function initializeDashboard() {
  if (window.auth) {
    const authInitialized = await window.auth.initAuth();
    if (!authInitialized || !window.auth.isAuthenticated()) {
      if (window.location.pathname !== '/login.html') {
        window.location.href = '/login.html';
        return;
      }
    }
  }
  
  loadOverview();
  loadChannels();
  loadJobs();
  loadPosts();
  loadWebhooks();
  loadLogs();
}

document.addEventListener('DOMContentLoaded', () => {
  initializeDashboard();
});