import { GridLayer, type Coords, type DoneCallback, type TileEvent } from 'leaflet'
import { loadMapTile } from './d1ApiService'

export class TrackMapLayer extends GridLayer {
  private readonly pending = new WeakMap<HTMLElement, AbortController>()

  constructor(private readonly layer: 'vec' | 'cva') {
    super({ minZoom: 1, maxZoom: 18, attribution: '<a href="https://www.tianditu.gov.cn/" target="_blank" rel="noopener noreferrer">天地图</a>' })
    this.on('tileunload', ({ tile }: TileEvent) => this.pending.get(tile)?.abort())
  }

  protected createTile({ z, x, y }: Coords, done: DoneCallback): HTMLImageElement {
    const tile = document.createElement('img')
    tile.alt = ''
    const controller = new AbortController()
    this.pending.set(tile, controller)
    void loadMapTile(this.layer, z, x, y, controller.signal).then(async blob => {
      if (controller.signal.aborted) return
      const url = URL.createObjectURL(blob)
      try {
        tile.src = url
        await tile.decode()
        if (!controller.signal.aborted) done(undefined, tile)
      } finally {
        URL.revokeObjectURL(url)
      }
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) done(error instanceof Error ? error : new Error('底图加载失败'), tile)
    }).finally(() => this.pending.delete(tile))
    return tile
  }
}
