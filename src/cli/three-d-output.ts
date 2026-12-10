const threeDOutputExtensions = new Map([
  ["model/gltf-binary", "glb"],
  ["model/gltf+json", "gltf"],
  ["model/vnd.usdz+zip", "usdz"],
  ["model/obj", "obj"],
  ["model/stl", "stl"],
  ["gltf-binary", "glb"],
  ["gltf+json", "gltf"],
  ["vnd.usdz+zip", "usdz"],
  ["glb", "glb"],
  ["gltf", "gltf"],
  ["usdz", "usdz"],
  ["obj", "obj"],
  ["stl", "stl"],
]);

export function resolveThreeDOutputExtension(mediaType: string, format: unknown): string {
  const normalizedMediaType = mediaType.split(";")[0]?.trim().toLowerCase() ?? "";
  const normalizedFormat = typeof format === "string" ? format.trim().toLowerCase().replace(/^\./, "") : "";
  const mediaExtension = threeDOutputExtensions.get(normalizedMediaType);
  if (mediaExtension) return mediaExtension;
  const formatExtension = threeDOutputExtensions.get(normalizedFormat);
  if (formatExtension) return formatExtension;
  return normalizedMediaType.split("/")[1]?.split("+")[0] || "3d";
}
