/**
 * map UI, search, posts and comments
 * data comes from the API in server.ts
 */
const leaflet = (globalThis as typeof globalThis & { L: any }).L;
const map = leaflet.map("map").setView([35.6171, -82.5665], 13);

leaflet
  .tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution:
      '&copy; <a href="https://openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  })
  .addTo(map);

type Marker = {
  id: number;
  lat: number;
  lng: number;
  title: string;
  description?: string;
  tags?: string[];
  price?: number | null;
  available_from?: string | null;
  available_to?: string | null;
};
type WorkspaceTab = {
  key: string;
  label: string;
  markerId?: number;
  results?: Marker[];
  selectedMarkerId?: number;
};

const markerLayers = new Map<number, any>();
const tabs: WorkspaceTab[] = [];
let highlightedIds = new Set<number>();
let selectedResultId: number | null = null;
let openedMarkerId: number | null = null;
let activeTabKey: string | null = null;
let searchSequence = 0;
let areaSelectionActive = false;
let areaPoints: Array<{ lat: number; lng: number }> = [];
let areaRectangle: any = null;
let postLocation: { lat: number; lng: number } | null = null;
let editingMarkerId: number | null = null;

const savedWorkspaceWidth = Number(localStorage.getItem("workspaceWidth"));
if (savedWorkspaceWidth >= 260 && savedWorkspaceWidth <= 760) {
  document.documentElement.style.setProperty(
    "--workspace-width",
    `${savedWorkspaceWidth}px`,
  );
}

const searchPanelElement = document.getElementById(
  "searchPanel",
) as HTMLElement;
const searchFieldsElement = document.getElementById(
  "searchFields",
) as HTMLElement;
const toggleSearchPanel = document.getElementById(
  "toggleSearchPanel",
) as HTMLButtonElement;
const workspacePanelElement = document.getElementById(
  "workspacePanel",
) as HTMLElement;
const workspaceWidthControl = document.getElementById(
  "workspaceWidth",
) as HTMLInputElement;
const workspaceTabList = document.getElementById(
  "workspaceTabList",
) as HTMLElement;
if (savedWorkspaceWidth >= 260 && savedWorkspaceWidth <= 760) {
  workspaceWidthControl.value = String(savedWorkspaceWidth);
}

setupTagSuggestions(document.getElementById("searchTags") as HTMLInputElement);
setupTagSuggestions(
  document.getElementById("searchExcludeTags") as HTMLInputElement,
);
setupTagSuggestions(document.getElementById("postTags") as HTMLInputElement);

workspaceWidthControl.addEventListener("input", () => {
  const width = Number(workspaceWidthControl.value);
  document.documentElement.style.setProperty("--workspace-width", `${width}px`);
  localStorage.setItem("workspaceWidth", String(width));
});

function syncWorkspaceTop() {
  const top = Math.ceil(searchPanelElement.getBoundingClientRect().bottom);
  document.documentElement.style.setProperty("--workspace-top", `${top}px`);
}

function setSearchCollapsed(collapsed: boolean) {
  searchPanelElement.classList.toggle("collapsed", collapsed);
  document.body.classList.toggle("search-collapsed", collapsed);
  searchFieldsElement.hidden = collapsed;
  toggleSearchPanel.setAttribute("aria-expanded", String(!collapsed));
  toggleSearchPanel.textContent = collapsed
    ? "Expand search"
    : "Collapse search";
  localStorage.setItem("searchCollapsed", String(collapsed));
  syncWorkspaceTop();
}

new ResizeObserver(syncWorkspaceTop).observe(searchPanelElement);
window.addEventListener("resize", syncWorkspaceTop);
toggleSearchPanel.addEventListener("click", () => {
  setSearchCollapsed(!searchPanelElement.classList.contains("collapsed"));
});
setSearchCollapsed(localStorage.getItem("searchCollapsed") === "true");
syncWorkspaceTop();

new ResizeObserver(() => {
  if (workspacePanelElement.classList.contains("hidden")) return;
  const width = Math.max(
    260,
    Math.min(
      760,
      Math.round(workspacePanelElement.getBoundingClientRect().width),
    ),
  );
  document.documentElement.style.setProperty("--workspace-width", `${width}px`);
  workspaceWidthControl.value = String(Math.max(260, Math.min(760, width)));
  localStorage.setItem("workspaceWidth", String(width));
}).observe(workspacePanelElement);

function captureAreaPoint(latlng: { lat: number; lng: number }): boolean {
  if (!areaSelectionActive) return false;
  const point = { lat: latlng.lat, lng: latlng.lng };
  const index = areaPoints.length + 1;
  areaPoints.push(point);
  (document.getElementById(`areaLat${index}`) as HTMLInputElement).value =
    point.lat.toFixed(6);
  (document.getElementById(`areaLng${index}`) as HTMLInputElement).value =
    point.lng.toFixed(6);
  if (areaPoints.length === 2) {
    const bounds = [
      [
        Math.min(areaPoints[0].lat, point.lat),
        Math.min(areaPoints[0].lng, point.lng),
      ],
      [
        Math.max(areaPoints[0].lat, point.lat),
        Math.max(areaPoints[0].lng, point.lng),
      ],
    ];
    areaRectangle = leaflet
      .rectangle(bounds, { color: "#13816d", weight: 2 })
      .addTo(map);
    areaSelectionActive = false;
    setAreaPickerState(false);
  }
  return true;
}

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (char) => {
    const entities: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return entities[char];
  });
}

function truncateText(value: unknown, limit = 150): string {
  const text = String(value ?? "");
  return text.length > limit ? `${text.slice(0, limit).trimEnd()}...` : text;
}

function formatPrice(value: unknown): string {
  const price = Number(value);
  return Number.isFinite(price)
    ? new Intl.NumberFormat(undefined, {
        style: "currency",
        currency: "USD",
      }).format(price)
    : "Price unavailable";
}

function formatAvailability(from?: string | null, to?: string | null): string {
  if (!from && !to) return "Availability not specified";
  const format = (date: string) =>
    new Date(`${String(date).slice(0, 10)}T00:00:00`).toLocaleDateString();
  if (from && to) return `${format(from)} - ${format(to)}`;
  return from ? `From ${format(from)}` : `Through ${format(to!)}`;
}

function refreshMarkerHighlights() {
  markerLayers.forEach((layer, id) => {
    const element = layer.getElement();
    if (!element) return;
    element.classList.remove("marker-search", "marker-result", "marker-open");
    if (id === openedMarkerId) element.classList.add("marker-open");
    else if (id === selectedResultId) element.classList.add("marker-result");
    else if (highlightedIds.has(id)) element.classList.add("marker-search");
  });
}

function addMarkerToMap(marker: Marker) {
  const layer = leaflet
    .marker([marker.lat, marker.lng], {
      icon: leaflet.divIcon({
        className: "map-pin",
        html: '<span class="pin-shape"></span>',
        iconSize: [28, 38],
        iconAnchor: [14, 36],
        popupAnchor: [0, -32],
      }),
    })
    .addTo(map);
  markerLayers.set(marker.id, layer);
  layer.on("click", (event: any) => {
    if (areaSelectionActive) {
      leaflet.DomEvent.stopPropagation(event.originalEvent);
      captureAreaPoint(event.latlng);
      return;
    }
    void showMarkerDetail(marker.id);
  });
  layer.on("add", refreshMarkerHighlights);
  refreshMarkerHighlights();
  return layer;
}

async function loadMarkers() {
  const token = localStorage.getItem("token");
  const response = await fetch("/api/markers", {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!response.ok) return;
  const markers: Marker[] = await response.json();
  markers.forEach(addMarkerToMap);
  const markerId = Number(
    new URLSearchParams(window.location.search).get("marker"),
  );
  if (markerId && markerLayers.has(markerId)) await showMarkerDetail(markerId);
  const editId = Number(
    new URLSearchParams(window.location.search).get("edit"),
  );
  if (editId) {
    const token = localStorage.getItem("token");
    const response = await fetch(`/api/markers/${editId}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (response.ok) {
      const marker = await response.json();
      if (marker.is_owner) {
        history.replaceState(null, "", "/");
        openPostDialog({ lat: marker.lat, lng: marker.lng }, marker);
      }
    }
  }
}

function renderWorkspace() {
  document.body.classList.toggle("workspace-open", tabs.length > 0);
  const tabsElement = workspaceTabList;
  tabsElement.innerHTML = tabs
    .map(
      (
        tab,
      ) => `<div class="workspace-tab${tab.key === activeTabKey ? " active" : ""}">
        <button class="tab-select" role="tab" aria-selected="${tab.key === activeTabKey}" data-tab="${escapeHtml(tab.key)}">${escapeHtml(tab.label)}</button>
        ${tab.key === "search" ? "" : `<button class="tab-close" aria-label="Close ${escapeHtml(tab.label)}" data-close="${escapeHtml(tab.key)}">&times;</button>`}
      </div>`,
    )
    .join("");

  tabsElement
    .querySelectorAll<HTMLButtonElement>("[data-tab]")
    .forEach((button) => {
      button.onclick = () => {
        activeTabKey = button.dataset.tab || "search";
        const tab = tabs.find((item) => item.key === activeTabKey);
        if (tab?.markerId) {
          openedMarkerId = tab.markerId;
          const marker = markerLayers.get(tab.markerId);
          if (marker) map.panTo(marker.getLatLng());
        } else {
          openedMarkerId = null;
        }
        highlightedIds = new Set(
          (tab?.results || []).map((marker) => marker.id),
        );
        selectedResultId = tab?.selectedMarkerId ?? null;
        refreshMarkerHighlights();
        renderWorkspace();
      };
    });
  tabsElement
    .querySelectorAll<HTMLButtonElement>("[data-close]")
    .forEach((button) => {
      button.onclick = (event) => {
        event.stopPropagation();
        const key = button.dataset.close;
        const index = tabs.findIndex((tab) => tab.key === key);
        const [closed] = tabs.splice(index, 1);
        if (closed?.markerId === openedMarkerId) openedMarkerId = null;
        if (activeTabKey === key) {
          activeTabKey = tabs[tabs.length - 1]?.key ?? null;
          const activeTab = tabs.find((tab) => tab.key === activeTabKey);
          highlightedIds = new Set(
            (activeTab?.results || []).map((marker) => marker.id),
          );
          selectedResultId = activeTab?.selectedMarkerId ?? null;
        }
        refreshMarkerHighlights();
        renderWorkspace();
      };
    });

  const panel = document.getElementById("workspacePanel") as HTMLElement;
  const activeTab = tabs.find((tab) => tab.key === activeTabKey);
  if (!activeTab) {
    panel.innerHTML = "";
    panel.classList.add("hidden");
    return;
  }
  panel.classList.remove("hidden");
  if (activeTab.results) {
    panel.innerHTML = activeTab.results.length
      ? activeTab.results
          .map(
            (
              marker,
            ) => `<button class="result${marker.id === selectedResultId ? " selected" : ""}" data-result="${marker.id}">
                <strong>${escapeHtml(marker.title)}<span class="result-price">${marker.price == null ? "Price unavailable" : formatPrice(marker.price)}</span></strong><span>${escapeHtml(truncateText(marker.description))}</span>
                <span class="result-dates">${escapeHtml(formatAvailability(marker.available_from, marker.available_to))}</span>
              <span class="post-tags">${(marker.tags || []).map((tag) => `<span class="tag">${escapeHtml(tag)}</span>`).join("")}</span>
            </button>`,
          )
          .join("")
      : '<p class="empty-state">no matching posts</p>';
    panel
      .querySelectorAll<HTMLButtonElement>("[data-result]")
      .forEach((button) => {
        button.onclick = () => {
          selectedResultId = Number(button.dataset.result);
          activeTab.selectedMarkerId = selectedResultId;
          const marker = activeTab.results?.find(
            (item) => item.id === selectedResultId,
          );
          if (marker)
            map.setView([marker.lat, marker.lng], Math.max(map.getZoom(), 15));
          refreshMarkerHighlights();
          renderWorkspace();
        };
      });
    return;
  }
  if (activeTab.markerId) void renderMarkerDetail(activeTab.markerId);
}

async function showMarkerDetail(id: number) {
  let tab = tabs.find((item) => item.markerId === id);
  if (!tab) {
    const token = localStorage.getItem("token");
    const response = await fetch(`/api/markers/${id}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!response.ok) return;
    const marker = await response.json();
    tab = { key: `marker-${id}`, label: marker.title, markerId: id };
    tabs.push(tab);
    markerCache.set(id, marker);
  }
  activeTabKey = tab.key;
  openedMarkerId = id;
  selectedResultId = null;
  refreshMarkerHighlights();
  renderWorkspace();
}

const markerCache = new Map<number, any>();

async function renderMarkerDetail(id: number) {
  let marker = markerCache.get(id);
  if (!marker) {
    const token = localStorage.getItem("token");
    const response = await fetch(`/api/markers/${id}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!response.ok) return;
    marker = await response.json();
    markerCache.set(id, marker);
  }
  const panel = document.getElementById("workspacePanel") as HTMLElement;
  panel.innerHTML = `
    <article class="post-detail">
        <header class="post-heading">
          <div>
            <p class="eyebrow">Community post</p>
            <h2>${escapeHtml(marker.title)}</h2>
            <p class="post-author">Posted by <a href="/profile.html?id=${encodeURIComponent(marker.user_id)}">${escapeHtml(marker.username || "User")}</a></p>
          </div>
          <details class="action-menu">
            <summary aria-label="Post actions">•••</summary>
            <div class="action-menu-items">
              <button id="favBtn" type="button">${marker.is_favorited ? "Unfavorite post" : "Favorite post"}</button>
              ${marker.is_owner ? '<button id="editPost" type="button">Edit post</button>' : '<button id="reportPost" type="button">Report post</button><button id="reportAuthor" type="button">Report user</button><button id="hideAuthor" type="button">Hide this user\'s posts</button>'}
            </div>
          </details>
        </header>
        ${marker.image_url ? `<img class="post-image" src="${escapeHtml(marker.image_url)}" alt="Image for ${escapeHtml(marker.title)}" />` : ""}
        <div class="post-tags">${(marker.tags || []).map((tag: string) => `<span class="tag-group"><span class="tag">${escapeHtml(tag)}</span><button type="button" class="tag-hide" data-hide-tag="${escapeHtml(tag)}" aria-label="Hide posts tagged ${escapeHtml(tag)}" title="Hide this tag">Hide</button></span>`).join("")}</div>
        <p class="post-price">${marker.price == null ? "Price unavailable" : formatPrice(marker.price)}</p>
        <p class="post-availability">${escapeHtml(formatAvailability(marker.available_from, marker.available_to))}</p>
        <p class="post-description">${escapeHtml(marker.description || "")}</p>
        <section class="post-comments">
          <h3>Comments <span>${(marker.comments || []).length}</span></h3>
          <div class="comments-list">${
            (marker.comments || [])
              .map((comment: any) => {
                const ownComment =
                  marker.viewer_id &&
                  Number(marker.viewer_id) === Number(comment.user_id);
                return `<div class="comment">
              <header class="comment-meta"><strong><a href="/profile.html?id=${encodeURIComponent(comment.user_id)}">${escapeHtml(comment.username)}</a></strong><time>${new Date(comment.created_at).toLocaleString()}</time>
                <details class="action-menu comment-menu"><summary aria-label="Comment actions">•••</summary><div class="action-menu-items">
                  ${ownComment ? `<button type="button" data-edit-comment="${comment.id}">Edit comment</button><button type="button" data-delete-comment="${comment.id}">Delete comment</button>` : `<button type="button" data-report-comment="${comment.id}">Report comment</button>`}
                </div></details>
              </header>
              <p>${escapeHtml(comment.body)}</p>
            </div>`;
              })
              .join("") || '<p class="empty-state">no comments yet</p>'
          }</div>
        </section>
      <div class="comment-compose"><textarea id="commentBody" placeholder="Write a comment" aria-label="Comment"></textarea><button id="postComment">Post comment</button></div>
    </article>`;

  document.getElementById("favBtn")!.onclick = async () => {
    const token = localStorage.getItem("token");
    if (!token) return (window.location.href = "/login.html");
    const response = await fetch(`/api/markers/${id}/favorite`, {
      method: marker.is_favorited ? "DELETE" : "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    if (response.ok) {
      marker.is_favorited = !marker.is_favorited;
      (document.getElementById("favBtn") as HTMLButtonElement).textContent =
        marker.is_favorited ? "Unfavorite post" : "Favorite post";
    }
  };
  document.getElementById("editPost")?.addEventListener("click", () => {
    openPostDialog({ lat: marker.lat, lng: marker.lng }, marker);
  });
  document.getElementById("reportPost")?.addEventListener("click", async () => {
    const token = localStorage.getItem("token");
    if (!token) return (window.location.href = "/login.html");
    const reason = prompt("Why are you reporting this post?")?.trim();
    if (!reason) return;
    await fetch(`/api/markers/${id}/report`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ reason }),
    });
  });
  document
    .getElementById("reportAuthor")
    ?.addEventListener("click", async () => {
      const token = localStorage.getItem("token");
      if (!token) return (window.location.href = "/login.html");
      const reason = prompt("Why are you reporting this user?")?.trim();
      if (!reason) return;
      await fetch(`/api/users/${marker.user_id}/report`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ reason }),
      });
    });
  document.getElementById("hideAuthor")?.addEventListener("click", async () => {
    const token = localStorage.getItem("token");
    if (!token) return (window.location.href = "/login.html");
    const response = await fetch(`/api/users/${marker.user_id}/hide`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    if (response.ok) window.location.reload();
  });
  document
    .querySelectorAll<HTMLButtonElement>("[data-hide-tag]")
    .forEach((button) => {
      button.onclick = async () => {
        const token = localStorage.getItem("token");
        if (!token) return (window.location.href = "/login.html");
        const tag = button.dataset.hideTag || "";
        const response = await fetch(
          `/api/tags/${encodeURIComponent(tag)}/hide`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${token}` },
          },
        );
        if (response.ok) window.location.reload();
      };
    });
  document
    .querySelectorAll<HTMLButtonElement>("[data-edit-comment]")
    .forEach((button) => {
      button.onclick = async () => {
        const token = localStorage.getItem("token");
        if (!token) return (window.location.href = "/login.html");
        const current = marker.comments.find(
          (comment: any) => comment.id === Number(button.dataset.editComment),
        );
        const body = prompt("Edit comment:", current?.body)?.trim();
        if (!body) return;
        const response = await fetch(
          `/api/comments/${button.dataset.editComment}`,
          {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ body }),
          },
        );
        if (response.ok) {
          markerCache.delete(id);
          await renderMarkerDetail(id);
        }
      };
    });
  document
    .querySelectorAll<HTMLButtonElement>("[data-delete-comment]")
    .forEach((button) => {
      button.onclick = async () => {
        if (!confirm("Delete this comment?")) return;
        const token = localStorage.getItem("token");
        if (!token) return (window.location.href = "/login.html");
        const response = await fetch(
          `/api/comments/${button.dataset.deleteComment}`,
          {
            method: "DELETE",
            headers: { Authorization: `Bearer ${token}` },
          },
        );
        if (response.ok) {
          markerCache.delete(id);
          await renderMarkerDetail(id);
        }
      };
    });
  document
    .querySelectorAll<HTMLButtonElement>("[data-report-comment]")
    .forEach((button) => {
      button.onclick = async () => {
        const token = localStorage.getItem("token");
        if (!token) return (window.location.href = "/login.html");
        const reason = prompt("Why are you reporting this comment?")?.trim();
        if (!reason) return;
        await fetch(`/api/comments/${button.dataset.reportComment}/report`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ reason }),
        });
      };
    });
  document.getElementById("postComment")!.onclick = async () => {
    const token = localStorage.getItem("token");
    if (!token) return (window.location.href = "/login.html");
    const input = document.getElementById("commentBody") as HTMLTextAreaElement;
    const body = input.value.trim();
    if (!body) return;
    const response = await fetch(`/api/markers/${id}/comments`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ body }),
    });
    if (response.ok) {
      markerCache.delete(id);
      await renderMarkerDetail(id);
    }
  };
}

document
  .getElementById("searchForm")!
  .addEventListener("submit", async (event) => {
    event.preventDefault();
    if (areaSelectionActive || areaPoints.length === 1) {
      return;
    }
    const params = new URLSearchParams();
    const query = (
      document.getElementById("searchQuery") as HTMLInputElement
    ).value.trim();
    const tags = (
      document.getElementById("searchTags") as HTMLInputElement
    ).value.trim();
    const excludeTags = (
      document.getElementById("searchExcludeTags") as HTMLInputElement
    ).value.trim();
    const availableFrom = (
      document.getElementById("availableFrom") as HTMLInputElement
    ).value;
    const availableTo = (
      document.getElementById("availableTo") as HTMLInputElement
    ).value;
    const minPrice = (document.getElementById("minPrice") as HTMLInputElement)
      .value;
    const maxPrice = (document.getElementById("maxPrice") as HTMLInputElement)
      .value;
    const submitter = (event as SubmitEvent).submitter;
    const sortBy =
      submitter instanceof HTMLButtonElement
        ? submitter.dataset.sort || "newest"
        : "newest";
    if (query) params.set("query", query);
    if (tags) params.set("tags", tags);
    if (excludeTags) params.set("excludeTags", excludeTags);
    if (availableFrom) params.set("availableFrom", availableFrom);
    if (availableTo) params.set("availableTo", availableTo);
    if (minPrice) params.set("minPrice", minPrice);
    if (maxPrice) params.set("maxPrice", maxPrice);
    params.set("sortBy", sortBy);
    const coordinateFields = ["areaLat1", "areaLng1", "areaLat2", "areaLng2"];
    const coordinates = coordinateFields.map((id) =>
      (document.getElementById(id) as HTMLInputElement).value.trim(),
    );
    if (coordinates.some(Boolean) && !coordinates.every(Boolean)) {
      return;
    }
    if (coordinates.every(Boolean)) {
      const [lat1, lng1, lat2, lng2] = coordinates.map(Number);
      if (
        ![lat1, lng1, lat2, lng2].every(Number.isFinite) ||
        Math.abs(lat1) > 90 ||
        Math.abs(lat2) > 90 ||
        Math.abs(lng1) > 180 ||
        Math.abs(lng2) > 180
      ) {
        return;
      }
      params.set("north", String(Math.max(lat1, lat2)));
      params.set("south", String(Math.min(lat1, lat2)));
      params.set("east", String(Math.max(lng1, lng2)));
      params.set("west", String(Math.min(lng1, lng2)));
    }
    if (availableFrom && availableTo && availableFrom > availableTo) {
      return;
    }
    if (
      (minPrice &&
        (!Number.isFinite(Number(minPrice)) || Number(minPrice) < 0)) ||
      (maxPrice &&
        (!Number.isFinite(Number(maxPrice)) || Number(maxPrice) < 0)) ||
      (minPrice && maxPrice && Number(minPrice) > Number(maxPrice))
    ) {
      return;
    }

    try {
      const token = localStorage.getItem("token");
      const response = await fetch(`/api/markers/search?${params.toString()}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!response.ok) {
        return;
      }
      const results: Marker[] = await response.json();
      const label =
        query ||
        tags ||
        (minPrice || maxPrice ? "Price search" : "") ||
        (coordinates.every(Boolean) ? "Area search" : "All markers");
      const tab: WorkspaceTab = {
        key: `search-${++searchSequence}`,
        label: `${label} (${results.length})`,
        results,
      };
      tabs.push(tab);
      activeTabKey = tab.key;
      highlightedIds = new Set(results.map((marker) => marker.id));
      selectedResultId = null;
      openedMarkerId = null;
      refreshMarkerHighlights();
      renderWorkspace();
    } catch {}
  });

async function renderAuthStatus() {
  const status = document.getElementById("authStatus") as HTMLElement;
  const token = localStorage.getItem("token");
  if (!token) {
    status.innerHTML =
      '<a href="/login.html">Login</a><a href="/register.html">Register</a>';
    return;
  }
  const response = await fetch("/api/me", {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    localStorage.removeItem("token");
    status.innerHTML =
      '<a href="/login.html">Login</a><a href="/register.html">Register</a>';
    return;
  }
  const user = await response.json();
  status.innerHTML = `<span>${escapeHtml(user.username)}</span><a href="/profile.html">Profile</a>${user.is_admin ? '<a href="/admin.html">Admin</a>' : ""}<button id="logoutBtn" class="icon-only-button" aria-label="Log Out" title="Log Out"><span aria-hidden="true">⍈</span></button>`;
  document.getElementById("logoutBtn")!.onclick = () => {
    localStorage.removeItem("token");
    window.location.reload();
  };
}

const postDialog = document.getElementById("postDialog") as HTMLDialogElement;
const postForm = document.getElementById("postForm") as HTMLFormElement;
const postImageInput = document.getElementById(
  "postImageUrl",
) as HTMLInputElement;
const imagePreview = document.getElementById(
  "imagePreview",
) as HTMLImageElement;
const imageUrlError = document.getElementById("imageUrlError") as HTMLElement;

function closePostDialog() {
  postDialog.close();
  editingMarkerId = null;
  postLocation = null;
}

function validateImageLink(value: string): boolean {
  if (!value) return true;
  try {
    const url = new URL(value);
    return (
      ["http:", "https:"].includes(url.protocol) &&
      /\.(png|jpe?g|gif|webp|avif)$/i.test(url.pathname)
    );
  } catch {
    return false;
  }
}

function updateImagePreview() {
  const value = postImageInput.value.trim();
  imageUrlError.classList.add("hidden");
  if (!value) {
    imagePreview.classList.add("hidden");
    imagePreview.removeAttribute("src");
    return;
  }
  if (!validateImageLink(value)) {
    imagePreview.classList.add("hidden");
    imageUrlError.textContent =
      "use a direct image link ending in .jpg, .png, .gif, .webp, or .avif";
    imageUrlError.classList.remove("hidden");
    return;
  }
  imagePreview.src = value;
  imagePreview.classList.remove("hidden");
}

function openPostDialog(location: { lat: number; lng: number }, marker?: any) {
  postLocation = location;
  editingMarkerId = marker?.id ?? null;
  (document.getElementById("postDialogTitle") as HTMLElement).textContent =
    marker ? "Edit post" : "Create a post";
  (document.getElementById("savePost") as HTMLButtonElement).textContent =
    marker ? "Save changes" : "Publish post";
  (document.getElementById("postTitle") as HTMLInputElement).value =
    marker?.title || "";
  (document.getElementById("postDescription") as HTMLTextAreaElement).value =
    marker?.description || "";
  (document.getElementById("postTags") as HTMLInputElement).value = (
    marker?.tags || []
  ).join(", ");
  postImageInput.value = marker?.image_url || "";
  (document.getElementById("postPrice") as HTMLInputElement).value =
    marker?.price == null ? "" : String(marker.price);
  (document.getElementById("postAvailableFrom") as HTMLInputElement).value =
    marker?.available_from ? String(marker.available_from).slice(0, 10) : "";
  (document.getElementById("postAvailableTo") as HTMLInputElement).value =
    marker?.available_to ? String(marker.available_to).slice(0, 10) : "";
  (document.getElementById("postCoordinates") as HTMLElement).textContent =
    `Location: ${location.lat.toFixed(5)}, ${location.lng.toFixed(5)}`;
  imageUrlError.classList.add("hidden");
  updateImagePreview();
  postDialog.showModal();
}

document
  .getElementById("closePostDialog")!
  .addEventListener("click", closePostDialog);
document
  .getElementById("cancelPostDialog")!
  .addEventListener("click", closePostDialog);
postImageInput.addEventListener("input", updateImagePreview);
imagePreview.addEventListener("error", () => {
  imagePreview.classList.add("hidden");
  imageUrlError.textContent = "couldn't load that image";
  imageUrlError.classList.remove("hidden");
});

postForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const token = localStorage.getItem("token");
  if (!token) {
    window.location.href = "/login.html";
    return;
  }
  if (!postLocation) return;
  const imageUrl = postImageInput.value.trim();
  if (!validateImageLink(imageUrl)) {
    updateImagePreview();
    return;
  }
  const availableFrom = (
    document.getElementById("postAvailableFrom") as HTMLInputElement
  ).value;
  const availableTo = (
    document.getElementById("postAvailableTo") as HTMLInputElement
  ).value;
  if (availableFrom && availableTo && availableFrom > availableTo) {
    return;
  }
  const payload = {
    ...postLocation,
    title: (
      document.getElementById("postTitle") as HTMLInputElement
    ).value.trim(),
    description: (
      document.getElementById("postDescription") as HTMLTextAreaElement
    ).value.trim(),
    price: Number(
      (document.getElementById("postPrice") as HTMLInputElement).value,
    ),
    available_from: availableFrom || null,
    available_to: availableTo || null,
    tags: (document.getElementById("postTags") as HTMLInputElement).value
      .split(",")
      .map((tag) => tag.trim())
      .filter(Boolean),
    image_url: imageUrl || null,
  };
  try {
    const response = await fetch(
      editingMarkerId ? `/api/markers/${editingMarkerId}` : "/api/markers",
      {
        method: editingMarkerId ? "PATCH" : "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      },
    );
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      return;
    }
    if (editingMarkerId) {
      closePostDialog();
      window.location.assign("/");
      return;
    }
    addMarkerToMap(result);
    map.panTo([result.lat, result.lng]);
    closePostDialog();
  } catch {}
});

document.getElementById("selectAreaPoints")!.addEventListener("click", () => {
  if (areaSelectionActive) {
    areaSelectionActive = false;
    areaPoints = [];
    ["areaLat1", "areaLng1", "areaLat2", "areaLng2"].forEach((id) => {
      (document.getElementById(id) as HTMLInputElement).value = "";
    });
    setAreaPickerState(false);
    return;
  }
  areaSelectionActive = true;
  areaPoints = [];
  setAreaPickerState(true);
  ["areaLat1", "areaLng1", "areaLat2", "areaLng2"].forEach((id) => {
    (document.getElementById(id) as HTMLInputElement).value = "";
  });
  if (areaRectangle) map.removeLayer(areaRectangle);
  areaRectangle = null;
});

function setAreaPickerState(active: boolean) {
  const button = document.getElementById(
    "selectAreaPoints",
  ) as HTMLButtonElement;
  button.setAttribute("aria-pressed", String(active));
  (button.querySelector(".button-label") as HTMLElement).textContent = active
    ? "Cancel area selection"
    : "Pick two points on map";
}

map.on("click", (event: any) => {
  if (captureAreaPoint(event.latlng)) return;
  if (!localStorage.getItem("token")) {
    window.location.href = "/login.html";
    return;
  }
  openPostDialog(event.latlng);
});

postDialog.addEventListener("click", (event) => {
  if (event.target === postDialog) closePostDialog();
});

renderWorkspace();
void renderAuthStatus();
void loadMarkers();
