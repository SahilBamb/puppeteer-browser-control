const THUMBNAIL_VARIANTS = [
  { key: 'maxresdefault', label: 'Max Resolution', width: 1280, height: 720 },
  { key: 'sddefault', label: 'Standard Definition', width: 640, height: 480 },
  { key: 'hqdefault', label: 'High Quality', width: 480, height: 360 },
  { key: 'mqdefault', label: 'Medium Quality', width: 320, height: 180 },
  { key: 'default', label: 'Default', width: 120, height: 90 },
];

function isLikelyVideoId(value) {
  return /^[A-Za-z0-9_-]{11}$/.test(String(value || '').trim());
}

function normalizeInput(rawInput) {
  return String(rawInput || '').trim();
}

function parseUrl(input) {
  try {
    return new URL(input);
  } catch (_error) {
    return null;
  }
}

function getVideoIdFromUrl(url) {
  const hostname = url.hostname.toLowerCase().replace(/^www\./, '');
  const pathParts = url.pathname.split('/').filter(Boolean);

  if (hostname === 'youtu.be') {
    return pathParts[0] || '';
  }

  if (
    hostname === 'youtube.com' ||
    hostname.endsWith('.youtube.com') ||
    hostname === 'youtube-nocookie.com' ||
    hostname.endsWith('.youtube-nocookie.com')
  ) {
    if (url.pathname === '/watch') {
      return url.searchParams.get('v') || '';
    }

    const marker = pathParts[0];
    if (['shorts', 'embed', 'live', 'v'].includes(marker)) {
      return pathParts[1] || '';
    }
  }

  return '';
}

function extractYouTubeVideoId(rawInput) {
  const input = normalizeInput(rawInput);
  if (!input) {
    throw new Error('Paste a YouTube URL or video ID.');
  }

  if (isLikelyVideoId(input)) {
    return input;
  }

  const url = parseUrl(input) || parseUrl(`https://${input}`);
  if (!url) {
    throw new Error('That does not look like a valid YouTube URL or video ID.');
  }

  const videoId = getVideoIdFromUrl(url);
  if (!isLikelyVideoId(videoId)) {
    throw new Error('Could not find a YouTube video ID in that input.');
  }

  return videoId;
}

function buildThumbnailVariants(videoId) {
  return THUMBNAIL_VARIANTS.map((variant) => ({
    ...variant,
    url: `https://i.ytimg.com/vi/${videoId}/${variant.key}.jpg`,
  }));
}

function resolveThumbnailSet(rawInput) {
  const videoId = extractYouTubeVideoId(rawInput);
  return {
    input: normalizeInput(rawInput),
    videoId,
    canonicalVideoUrl: `https://www.youtube.com/watch?v=${videoId}`,
    thumbnails: buildThumbnailVariants(videoId),
  };
}

module.exports = {
  THUMBNAIL_VARIANTS,
  extractYouTubeVideoId,
  buildThumbnailVariants,
  resolveThumbnailSet,
};
