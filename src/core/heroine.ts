const avatars = {
  aster: {
    name: 'Aster',
    file: './aster.vrm',
    download: 'Aster.vrm',
    credit: 'Aster · Anime Chaos',
  },
  mio: {
    name: 'Mio',
    file: './hero.vrm',
    download: 'Mio-Starbell.vrm',
    credit: 'Mio Starbell by V5 Games',
  },
}

const query = new URLSearchParams(globalThis.location?.search)
export const isAster = query.get('avatar') !== 'mio'
export const avatar = isAster ? avatars.aster : avatars.mio
const other = isAster ? 'mio' : 'aster'
query.set('avatar', other)
export const alternate = { name: avatars[other].name, url: '?' + query.toString() }
