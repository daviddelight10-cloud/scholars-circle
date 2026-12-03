/// <reference lib="webworker" />
import { precacheAndRoute, cleanupOutdatedCaches } from "workbox-precaching";
import { registerRoute } from "workbox-routing";
import { CacheFirst, NetworkFirst, StaleWhileRevalidate } from "workbox-strategies";
import { ExpirationPlugin } from "workbox-expiration";
import { CacheableResponsePlugin } from "workbox-cacheable-response";
import { initializeApp } from "firebase/app";
import { getMessaging, onBackgroundMessage } from "firebase/messaging/sw";

self.skipWaiting();
cleanupOutdatedCaches();

// Precache build assets injected by vite-plugin-pwa
precacheAndRoute(self.__WB_MANIFEST || []);

// Navigation requests: always go to network first, never serve stale HTML.
// Stale HTML references old chunk filenames that 404 on new deployments.
// Only fall back to offline.html when the network is truly unavailable.
registerRoute(
  ({ request }) => request.mode === "navigate",
  async ({ event }) => {
    try {
      const resp = await fetch(event.request, { cache: "no-store" });
      if (resp && resp.ok) {
        // Cache the fresh HTML for offline use
        const cache = await caches.open("pages-cache");
        cache.put(event.request, resp.clone());
        return resp;
      }
      throw new Error("Navigation response not ok");
    } catch (err) {
      // Network failed — try cached HTML, then offline page
      const cache = await caches.open("pages-cache");
      const cached = await cache.match(event.request);
      if (cached) return cached;
      const offline = await cache.match("/offline.html");
      if (offline) return offline;
      return Response.error();
    }
  }
);

// OCR engine files (worker/wasm/traineddata) — excluded from precache to keep
// install light; CacheFirst so first OCR run makes them available offline.
registerRoute(
  ({ url }) => url.pathname.startsWith("/ocr/"),
  new CacheFirst({ cacheName: "ocr-engine" })
);

// Avatars, covers, resource thumbs — CacheFirst so seen images survive
// offline. Opaque (no-cors) responses included; capped so it can't bloat.
registerRoute(
  ({ request }) => request.destination === "image",
  new CacheFirst({
    cacheName: "images",
    plugins: [
      new CacheableResponsePlugin({ statuses: [0, 200] }),
      new ExpirationPlugin({ maxEntries: 300, maxAgeSeconds: 60 * 60 * 24 * 30 }),
    ],
  })
);

// Cache Unsplash hero/cover images
registerRoute(
  ({ url }) => url.origin === "https://images.unsplash.com",
  new CacheFirst({
    cacheName: "unsplash-images",
    plugins: [new ExpirationPlugin({ maxEntries: 30, maxAgeSeconds: 60 * 60 * 24 * 30 })],
  })
);

// Subjects (include questions) — StaleWhileRevalidate: instant from cache, refresh in background
// Must be registered BEFORE the generic API route below
registerRoute(
  ({ url, request }) =>
    request.method === "GET" &&
    (url.port === "4000" || url.pathname.startsWith("/api/")) &&
    url.pathname.includes("/subjects"),
  new StaleWhileRevalidate({
    cacheName: "subjects-cache",
    plugins: [
      new CacheableResponsePlugin({ statuses: [200] }),
      new ExpirationPlugin({ maxEntries: 100, maxAgeSeconds: 60 * 60 * 24 * 7 }),
    ],
  })
);

// Network-first for all other API calls (port 4000 in dev, /api in prod)
// Only intercept GET requests — POST/PUT/DELETE (e.g. file uploads) must go
// directly to the network without a timeout that could abort large uploads.
// Range-bearing requests (pdf.js chunk reads) bypass the cache entirely:
// 206 partials aren't cacheable and a cached partial would poison the file.
// User-specific endpoints are never cached: responses are keyed by URL only
// (the bearer token is not part of the cache key), so a shared device could
// serve one user's private data to another when offline. The remaining cache
// is capped + short-lived so it can't grow unbounded or serve stale content.
const NEVER_CACHE_API = [
  "/api/auth", "/auth", "/api/users", "/users", "/api/messages", "/api/profile",
  "/api/badges", "/payment", "/api/gamification", "/gamification", "/api/study-group",
  "/study-group", "/api/arena", "/api/notifications", "/api/voice-session",
  "/api/folders", "/api/people", "/api/feed", "/classroom", "/api/user-data",
];
registerRoute(
  ({ url, request }) =>
    request.method === "GET" &&
    (url.port === "4000" || url.pathname.startsWith("/api/")) &&
    !request.headers.get("range") &&
    !NEVER_CACHE_API.some((p) => url.pathname.startsWith(p)),
  new NetworkFirst({
    cacheName: "api-cache",
    networkTimeoutSeconds: 6,
    plugins: [
      new CacheableResponsePlugin({ statuses: [200] }),
      new ExpirationPlugin({ maxEntries: 120, maxAgeSeconds: 60 * 60 }),
    ],
  })
);

// ============ FCM PUSH NOTIFICATION SUPPORT ============

// Initialize Firebase in the service worker for background message handling.
const firebaseApp = initializeApp({
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || "",
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || "",
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID || "",
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || "",
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || "",
  appId: import.meta.env.VITE_FIREBASE_APP_ID || "",
  measurementId: import.meta.env.VITE_FIREBASE_MEASUREMENT_ID || "",
});

try {
  const messaging = getMessaging(firebaseApp);

  // Handle data-only messages (messages without a notification payload).
  // When a notification payload IS present, FCM automatically displays it.
  onBackgroundMessage(messaging, (payload) => {
    console.log("[sw] FCM background message:", payload);
    const { title, body, ...rest } = payload.data || {};
    if (title || body) {
      self.registration.showNotification(title || "Scholar's Circle", {
        body: body || "You have a new notification",
        icon: "/icon-192.png",
        badge: "/icon-96.png",
        data: rest,
      });
    }
  });
} catch (err) {
  console.warn("[sw] Firebase Messaging init failed:", err);
}

// Handle push events as a fallback (e.g. if FCM doesn't auto-display).
// CRITICAL: this handler MUST always call showNotification, otherwise browsers
// will eventually unsubscribe the device (Chrome enforces "user-visible push only").
self.addEventListener('push', (event) => {
  console.log('[sw] push event received');

  // Robust payload parsing — the body may be JSON, text, or empty.
  let data = {};
  try {
    if (event.data) {
      try { data = event.data.json(); }
      catch { data = { title: "Scholar's Circle", body: event.data.text() }; }
    }
  } catch (err) {
    console.warn('[sw] push payload parse failed:', err);
    data = {};
  }

  const title = data.title || "Scholar's Circle";
  const body = data.body || 'You have a new notification';

  const notificationOptions = {
    body,
    icon: '/icon-192.png',
    badge: '/icon-96.png',
    vibrate: [200, 100, 200],
    requireInteraction: !!data.requireInteraction,
    tag: data.tag || 'default',
    renotify: !!data.tag, // re-alert when same tag updates
    data: data.data || {},
  };

  // Actions are optional and unsupported on some platforms (e.g. iOS Safari).
  if (Array.isArray(data.actions) && data.actions.length) {
    notificationOptions.actions = data.actions;
  }

  event.waitUntil(
    self.registration.showNotification(title, notificationOptions).catch((err) => {
      console.error('[sw] showNotification failed, retrying with minimal payload:', err);
      // Fall back to absolute minimum so the user still sees SOMETHING and the
      // browser doesn't auto-unsubscribe due to a missing user-visible push.
      return self.registration.showNotification(title, { body });
    })
  );
});

// Also surface push subscription changes (some browsers rotate endpoints).
self.addEventListener('pushsubscriptionchange', (event) => {
  console.log('[sw] pushsubscriptionchange — clients should re-subscribe on next visit');
});

// Handle notification click
self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const action = event.action;
  const data = event.notification.data;

  if (action === 'dismiss') {
    return;
  }

  // Open or focus the app
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true })
      .then((clientList) => {
        // If app is already open, focus it
        for (const client of clientList) {
          if (client.url.includes(self.location.origin) && 'focus' in client) {
            client.focus();
            // Post message to navigate to specific section if provided
            if (data?.tab || data?.liveCode) {
              // Forward the whole payload — Feed deep-links use feedTab/chatWith/joinGroup
              client.postMessage({ type: 'NAVIGATE', ...data });
            }
            return;
          }
        }
        // Otherwise open new window
        if (clients.openWindow) {
          let url = '/';
          if (data?.tab || data?.liveCode) {
            const p = new URLSearchParams();
            if (data.tab) p.set('tab', data.tab);
            const passthrough = { feedTab: 'feedTab', chatWith: 'chatWith', joinGroup: 'join', liveCode: 'live', battle: 'battle', ring: 'ring', callerName: 'ringFrom', groupName: 'ringGroup' };
            for (const [k, out] of Object.entries(passthrough)) {
              if (data[k]) p.set(out, data[k]);
            }
            url = `/?${p}`;
          }
          return clients.openWindow(url);
        }
      })
  );
});

// Handle notification close (track dismissal)
self.addEventListener('notificationclose', (event) => {
  console.log('Notification closed:', event.notification.tag);
});

// ============ PERIODIC BACKGROUND SYNC FOR REMINDERS ============

// Register for periodic sync when activated
self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // Try to register periodic background sync
      if ('periodicSync' in self.registration) {
        try {
          const status = await navigator.permissions.query({ name: 'periodic-background-sync' });
          if (status.state === 'granted') {
            await self.registration.periodicSync.register('study-reminders', {
              minInterval: 60 * 60 * 1000 // Check every hour
            });
            console.log('Periodic background sync registered');
          }
        } catch (err) {
          console.log('Periodic sync not supported:', err);
        }
      }
    })()
  );
});

// Handle periodic sync events
self.addEventListener('periodicsync', (event) => {
  if (event.tag === 'study-reminders') {
    event.waitUntil(checkAndSendReminders());
  }
});

// Check for pending reminders and send notifications
async function checkAndSendReminders() {
  try {
    // Get stored reminder data from IndexedDB or cache
    const cache = await caches.open('reminder-data');
    const response = await cache.match('/pending-reminders');
    
    if (response) {
      const reminders = await response.json();
      const now = Date.now();
      
      for (const reminder of reminders) {
        if (reminder.time <= now && !reminder.sent) {
          await self.registration.showNotification(reminder.title, {
            body: reminder.body,
            icon: '/icon-192.png',
            badge: '/icon-96.png',
            tag: reminder.id,
            data: reminder.data
          });
          
          // Mark as sent
          reminder.sent = true;
        }
      }
      
      // Update cache
      await cache.put('/pending-reminders', new Response(JSON.stringify(reminders)));
    }
  } catch (err) {
    console.error('Error checking reminders:', err);
  }
}

// Handle messages from the main app
self.addEventListener('message', (event) => {
  if (event.data.type === 'SCHEDULE_REMINDER') {
    scheduleReminder(event.data.reminder);
  } else if (event.data.type === 'CANCEL_REMINDER') {
    cancelReminder(event.data.id);
  } else if (event.data.type === 'CLEAR_CACHES') {
    // App detected stale chunks — purge everything and skip waiting
    caches.keys().then(keys => keys.forEach(k => caches.delete(k))).catch(() => {});
    self.skipWaiting();
  }
});

async function scheduleReminder(reminder) {
  try {
    const cache = await caches.open('reminder-data');
    let reminders = [];
    
    const existing = await cache.match('/pending-reminders');
    if (existing) {
      reminders = await existing.json();
    }
    
    reminders.push(reminder);
    await cache.put('/pending-reminders', new Response(JSON.stringify(reminders)));
  } catch (err) {
    console.error('Error scheduling reminder:', err);
  }
}

async function cancelReminder(id) {
  try {
    const cache = await caches.open('reminder-data');
    const existing = await cache.match('/pending-reminders');
    
    if (existing) {
      const reminders = await existing.json();
      const filtered = reminders.filter(r => r.id !== id);
      await cache.put('/pending-reminders', new Response(JSON.stringify(filtered)));
    }
  } catch (err) {
    console.error('Error canceling reminder:', err);
  }
}

console.log('Scholar\'s Circle Service Worker loaded with notification support');
