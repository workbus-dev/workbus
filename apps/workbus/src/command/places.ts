// Where the palette goes for each kind of thing, as a URL: a channel is /c/<path>, a doc its page,
// and a thread opens in the pane (?thread=<id>) over whatever route is showing, at one of its
// messages when it says so (?at=<id>: a search hit).
import { createContext, useContext } from 'react'

export type Places = {
  channel: (path: string) => string
  thread: (id: string) => string
  /** A thread opened at one of its messages. */
  message: (thread: string, id: string) => string
  doc: (id: string) => string
}

export const defaultPlaces: Places = {
  channel: (path) => '/c/' + path,
  thread: (id) => {
    const search = new URLSearchParams(location.search)
    search.set('thread', id)
    search.delete('at')
    search.delete('face')
    return location.pathname + '?' + search
  },
  message: (thread, id) => {
    const search = new URLSearchParams(location.search)
    search.set('thread', thread)
    search.delete('face')
    if (id === thread) search.delete('at')
    else search.set('at', id)
    return location.pathname + '?' + search
  },
  doc: (id) => '/docs/' + encodeURIComponent(id),
}

export const PlacesContext = createContext<Places>(defaultPlaces)
export const usePlaces = () => useContext(PlacesContext)
