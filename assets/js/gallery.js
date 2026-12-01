/* ==========================================================================
   Family Photo Gallery & Lightbox Preview Controller
   Loads photos from /database/gallery.json via fetch() and links tagged
   family members to their profiles using database.js.
   ========================================================================== */

import {
  loadDatabase,
  getMemberById,
  getFullName,
  resolveAssetUrl,
} from './database.js';

const GALLERY_URL = new URL('../../database/gallery.json', import.meta.url);

const state = {
  photos: [],
  categories: [],
  filteredPhotos: [],
  activeCategory: 'all',
  currentIndex: -1,
};

let gridEl;
let filtersEl;
let countEl;
let lightboxEl;
let lightboxImgEl;
let lightboxTitleEl;
let lightboxMetaEl;
let lightboxCaptionEl;
let lightboxTagsEl;
let closeBtnEl;
let prevBtnEl;
let nextBtnEl;

document.addEventListener('DOMContentLoaded', initGalleryPage);

async function initGalleryPage() {
  gridEl = document.querySelector('[data-gallery-grid]');
  filtersEl = document.querySelector('[data-gallery-filters]');
  countEl = document.querySelector('[data-gallery-count]');
  lightboxEl = document.querySelector('[data-lightbox]');
  lightboxImgEl = document.querySelector('[data-lightbox-img]');
  lightboxTitleEl = document.querySelector('[data-lightbox-title]');
  lightboxMetaEl = document.querySelector('[data-lightbox-meta]');
  lightboxCaptionEl = document.querySelector('[data-lightbox-caption]');
  lightboxTagsEl = document.querySelector('[data-lightbox-tags]');
  closeBtnEl = document.querySelector('[data-lightbox-close]');
  prevBtnEl = document.querySelector('[data-lightbox-prev]');
  nextBtnEl = document.querySelector('[data-lightbox-next]');

  if (!gridEl) return;

  try {
    const [galleryRes] = await Promise.all([
      fetch(GALLERY_URL, { cache: 'no-cache' }),
      loadDatabase(),
    ]);

    if (!galleryRes.ok) {
      throw new Error(`Failed to load gallery.json (HTTP ${galleryRes.status})`);
    }

    const galleryDoc = await galleryRes.json();
    state.photos = Array.isArray(galleryDoc.photos) ? galleryDoc.photos : [];
    state.categories = Array.isArray(galleryDoc.categories) ? galleryDoc.categories : [];

    renderCategoryFilters();
    renderGallery();
    initLightboxEvents();
  } catch (error) {
    console.error('Failed to load Family Gallery:', error);
    if (countEl) countEl.textContent = 'Unable to load gallery photos.';
  }
}

function renderCategoryFilters() {
  if (!filtersEl) return;
  filtersEl.replaceChildren();

  const categories = [
    ...new Set([...state.categories, ...state.photos.map((p) => p.category)].filter(Boolean)),
  ];

  const createPill = (label, value) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = value === state.activeCategory ? 'gallery-pill is-active' : 'gallery-pill';
    btn.textContent = label;
    btn.setAttribute('aria-pressed', String(value === state.activeCategory));
    btn.addEventListener('click', () => {
      state.activeCategory = value;
      filtersEl.querySelectorAll('.gallery-pill').forEach((pill) => {
        const active = pill === btn;
        pill.classList.toggle('is-active', active);
        pill.setAttribute('aria-pressed', String(active));
      });
      renderGallery();
    });
    return btn;
  };

  filtersEl.appendChild(createPill('All Photos', 'all'));
  categories.forEach((cat) => filtersEl.appendChild(createPill(cat, cat)));
}

function renderGallery() {
  state.filteredPhotos =
    state.activeCategory === 'all'
      ? state.photos
      : state.photos.filter((p) => p.category === state.activeCategory);

  if (countEl) {
    countEl.textContent = `Showing ${state.filteredPhotos.length} of ${state.photos.length} memories`;
  }

  gridEl.replaceChildren();

  state.filteredPhotos.forEach((photo, index) => {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'photo-card';
    card.setAttribute('aria-label', `Preview ${photo.title}`);

    const thumbWrap = document.createElement('div');
    thumbWrap.className = 'photo-thumb-wrap';

    const img = document.createElement('img');
    img.className = 'photo-thumb';
    img.src = resolveAssetUrl(photo.image);
    img.alt = photo.title;
    img.loading = 'lazy';

    thumbWrap.appendChild(img);

    if (photo.category) {
      const tag = document.createElement('span');
      tag.className = 'photo-category-tag';
      tag.textContent = photo.category;
      thumbWrap.appendChild(tag);
    }

    const body = document.createElement('div');
    body.className = 'photo-card-body';

    const title = document.createElement('h2');
    title.className = 'photo-card-title';
    title.textContent = photo.title;

    const meta = document.createElement('p');
    meta.className = 'photo-card-meta';
    meta.textContent = [photo.year, photo.location].filter(Boolean).join(' · ');

    const caption = document.createElement('p');
    caption.className = 'photo-card-caption';
    caption.textContent = photo.caption || '';

    body.append(title, meta, caption);
    card.append(thumbWrap, body);

    card.addEventListener('click', () => openLightbox(index));
    gridEl.appendChild(card);
  });
}

/* ==========================================================================
   Image Preview Lightbox
   ========================================================================== */

function initLightboxEvents() {
  closeBtnEl?.addEventListener('click', closeLightbox);
  prevBtnEl?.addEventListener('click', () => stepLightbox(-1));
  nextBtnEl?.addEventListener('click', () => stepLightbox(1));

  lightboxEl?.addEventListener('click', (event) => {
    if (event.target === lightboxEl) closeLightbox();
  });

  document.addEventListener('keydown', (event) => {
    if (!lightboxEl?.classList.contains('is-open')) return;
    if (event.key === 'Escape') closeLightbox();
    if (event.key === 'ArrowLeft') stepLightbox(-1);
    if (event.key === 'ArrowRight') stepLightbox(1);
  });
}

function openLightbox(index) {
  if (index < 0 || index >= state.filteredPhotos.length) return;
  state.currentIndex = index;
  updateLightboxContent();

  lightboxEl.classList.add('is-open');
  lightboxEl.setAttribute('aria-hidden', 'false');
  document.body.style.overflow = 'hidden';
  closeBtnEl?.focus();
}

function closeLightbox() {
  lightboxEl?.classList.remove('is-open');
  lightboxEl?.setAttribute('aria-hidden', 'true');
  document.body.style.overflow = '';
}

function stepLightbox(delta) {
  if (state.filteredPhotos.length === 0) return;
  state.currentIndex =
    (state.currentIndex + delta + state.filteredPhotos.length) %
    state.filteredPhotos.length;
  updateLightboxContent();
}

function updateLightboxContent() {
  const photo = state.filteredPhotos[state.currentIndex];
  if (!photo) return;

  if (lightboxImgEl) {
    lightboxImgEl.src = resolveAssetUrl(photo.image);
    lightboxImgEl.alt = photo.title;
  }
  if (lightboxTitleEl) lightboxTitleEl.textContent = photo.title;
  if (lightboxMetaEl) {
    lightboxMetaEl.textContent = [photo.date || photo.year, photo.location]
      .filter(Boolean)
      .join(' · ');
  }
  if (lightboxCaptionEl) lightboxCaptionEl.textContent = photo.caption || '';

  // Render clickable tagged family members
  if (lightboxTagsEl) {
    lightboxTagsEl.replaceChildren();
    const tagged = (photo.memberIds || [])
      .map((id) => getMemberById(id))
      .filter(Boolean);

    if (tagged.length > 0) {
      const label = document.createElement('span');
      label.className = 'lightbox-tags-label';
      label.textContent = 'Pictured:';
      lightboxTagsEl.appendChild(label);

      tagged.forEach((member) => {
        const link = document.createElement('a');
        link.className = 'lightbox-member-tag';
        link.href = `./members.html?member=${encodeURIComponent(member.id)}`;
        link.textContent = getFullName(member);
        lightboxTagsEl.appendChild(link);
      });
    }
  }
}
