const map = L.map("map").setView([35.6171, -82.5665], 13);

L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19,
  attribution:
    '&copy; <a href="https://openstreetmap.org/copyright">OpenStreetMap</a> contributors',
}).addTo(map);

L.marker([35.6171, -82.5665]).addTo(map).bindPopup("weeeee").openPopup();

map.on("click", async (e: any) => {
  const { lat, lng } = e.latlng;
  const title = prompt("Enter title:");
  const description = prompt("Enter description:");
  if (!title) return;
  const res = await fetch("/api/markers", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ lat, lng, title, description }),
  });
  const markerData = await res.json();
  addMarkerToMap(markerData);
});

function addMarkerToMap(marker: any) {
  L.marker([marker.lat, marker.lng])
    .addTo(map)
    .bindPopup(
      `<b>${marker.title}</b><br/>
       <a href="/marker.html?id=${marker.id}">View details</a>`,
    );
}

async function loadMarkers() {
  const res = await fetch("/api/markers");
  const markers = await res.json();

  markers.forEach(addMarkerToMap);
}
loadMarkers();
