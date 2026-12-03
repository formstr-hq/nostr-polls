/**
 * Links the AI reader can actually read. Static media, archives, and binary
 * documents are excluded: fetching an MP4/MP3/PDF and handing the bytes to a
 * text model is noise, not a summary.
 */
const NON_READABLE_EXT =
  /\.(?:png|jpe?g|gif|webp|avif|svg|bmp|ico|tiff?|heic|heif|mp4|webm|mov|m4v|ogv|mkv|avi|mp3|wav|m4a|aac|ogg|oga|opus|flac|pdf|zip|rar|7z|tar|gz|tgz|bz2|xz|apk|exe|dmg|iso|bin|docx?|xlsx?|pptx?|epub|mobi)$/i;

export function isReadableLink(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    return !NON_READABLE_EXT.test(url.pathname);
  } catch {
    return false;
  }
}
