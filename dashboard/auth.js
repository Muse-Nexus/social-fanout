// dashboard/auth.js
// Supabase auth client for the dashboard

const SUPABASE_URL = "";
const SUPABASE_ANON_KEY = "";

// Initialize Supabase client
const supabase = window.supabase
  ? window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY)
  : null;

// Auth state
let currentSession = null;
let currentUser = null;

// Initialize auth
async function initAuth() {
  if (!supabase) {
    console.error("Supabase client not loaded");
    return false;
  }

  try {
    const {
      data: { session },
      error,
    } = await supabase.auth.getSession();
    if (error) throw error;

    currentSession = session;
    currentUser = session?.user || null;

    // Update UI based on auth state
    updateAuthUI();

    // Listen for auth changes
    supabase.auth.onAuthStateChange((event, session) => {
      currentSession = session;
      currentUser = session?.user || null;
      updateAuthUI();

      // Reload dashboard data when auth state changes
      if (event === "SIGNED_IN" || event === "SIGNED_OUT") {
        window.location.reload();
      }
    });

    return true;
  } catch (error) {
    console.error("Auth init failed:", error);
    return false;
  }
}

// Update UI based on auth state
function updateAuthUI() {
  const authContainer = document.getElementById("auth-container");
  const userInfo = document.getElementById("user-info");
  const loginBtn = document.getElementById("login-btn");
  const logoutBtn = document.getElementById("logout-btn");
  const apiKeySection = document.getElementById("api-key-section");

  if (!authContainer) return;

  if (currentUser) {
    // User is logged in
    if (userInfo) {
      userInfo.innerHTML = `
        <div class="user-avatar">
          <img src="${currentUser.user_metadata?.avatar_url || "https://ui-avatars.com/api/?name=" + encodeURIComponent(currentUser.email)}"
            alt="${currentUser.email}"
               onerror="this.src='https://ui-avatars.com/api/?name='+encodeURIComponent('${currentUser.email}')">
        </div>
        <div class="user-details">
          <div class="user-name">${currentUser.user_metadata?.full_name || currentUser.email}</div>
          <div class="user-email">${currentUser.email}</div>
        </div>
      `;
    }

    if (loginBtn) loginBtn.style.display = "none";
    if (logoutBtn) logoutBtn.style.display = "block";
    if (apiKeySection) apiKeySection.style.display = "none";

    // Set API key from session token for API calls
    if (currentSession?.access_token) {
      localStorage.setItem("sp_session_token", currentSession.access_token);
      window.API_KEY = currentSession.access_token;
    }
  } else {
    // User is not logged in
    if (userInfo) userInfo.innerHTML = "";
    if (loginBtn) loginBtn.style.display = "block";
    if (logoutBtn) logoutBtn.style.display = "none";
    if (apiKeySection) apiKeySection.style.display = "block";

    // Clear session token
    localStorage.removeItem("sp_session_token");
    window.API_KEY = "";
  }
}

// Login with email/password
async function loginEmail(email, password) {
  if (!supabase) throw new Error("Supabase not loaded");

  const { data, error } = await supabase.auth.signInWithPassword({
    email,
    password,
  });

  if (error) throw error;
  return data;
}

// Login with magic link
async function loginMagicLink(email) {
  if (!supabase) throw new Error("Supabase not loaded");

  const { data, error } = await supabase.auth.signInWithOtp({
    email,
    options: {
      emailRedirectTo: window.location.origin + "/dashboard",
    },
  });

  if (error) throw error;
  return data;
}

// Login with Google
async function loginGoogle() {
  if (!supabase) throw new Error("Supabase not loaded");

  const { data, error } = await supabase.auth.signInWithOAuth({
    provider: "google",
    options: {
      redirectTo: window.location.origin + "/dashboard",
    },
  });

  if (error) throw error;
  return data;
}

// Logout
async function logout() {
  if (!supabase) throw new Error("Supabase not loaded");

  const { error } = await supabase.auth.signOut();
  if (error) throw error;
}

// Get current session token for API calls
function getSessionToken() {
  return (
    currentSession?.access_token ||
    localStorage.getItem("sp_session_token") ||
    ""
  );
}

// Check if user is authenticated
function isAuthenticated() {
  return !!currentUser;
}

// Get current user
function getCurrentUser() {
  return currentUser;
}

// Export for use in app.js
window.auth = {
  initAuth,
  loginEmail,
  loginMagicLink,
  loginGoogle,
  logout,
  getSessionToken,
  isAuthenticated,
  getCurrentUser,
  supabase,
};
