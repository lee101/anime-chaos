// The transferred bitmap is the submitted WebGPU surface, before the HUD.
// Read pixels and encode here so a shutter press never waits for the GPU
// fence on the animation thread. Reuse the backing store at a stable size.
let paper: OffscreenCanvas | undefined
let ink: OffscreenCanvasRenderingContext2D | null = null

interface Negative {
  serial: number
  image: ImageBitmap
}

async function printImage(image: ImageBitmap): Promise<Blob> {
  const { width, height } = image
  try {
    if (!paper || paper.width !== width || paper.height !== height) {
      paper = new OffscreenCanvas(width, height)
      ink = paper.getContext('2d', { alpha: false, willReadFrequently: true })
    }
    if (!ink) throw new Error('Cannot open field print surface')
    ink.drawImage(image, 0, 0)
  } finally {
    image.close()
  }
  // Each conversion snapshots this exposure synchronously, but the codecs
  // need not finish in shutter order (especially after a phone rotation).
  return paper.convertToBlob({ type: 'image/jpeg', quality: 0.965 })
}

self.onmessage = ({ data: { serial, image } }: MessageEvent<Negative>) => {
  void printImage(image).then(
    jpeg => self.postMessage({ serial, jpeg }),
    error => self.postMessage({ serial, failure: String(error) }),
  )
}

export {}
