package syremotets

import (
	"os"
	"sync"

	"github.com/tailscale/wireguard-go/tun"
)

const defaultAndroidMTU = 1280

// multiTUN implements a runtime-swappable tun.Device because Android VpnService
// descriptors are immutable and must be replaced whenever routes or DNS change.
type multiTUN struct {
	events chan tun.Event

	lifeMu sync.Mutex
	mu     sync.Mutex
	cur    *wrappedTUN
	notify chan struct{}
	closed bool
}

type wrappedTUN struct {
	dev  tun.Device
	stop chan struct{}
	wg   sync.WaitGroup
}

func newMultiTUN() *multiTUN {
	return &multiTUN{
		events: make(chan tun.Event, 8),
		notify: make(chan struct{}),
	}
}

func (m *multiTUN) signalChangedLocked() {
	close(m.notify)
	m.notify = make(chan struct{})
}

func (m *multiTUN) acquire() (*wrappedTUN, <-chan struct{}, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return nil, nil, true
	}
	if m.cur != nil {
		m.cur.wg.Add(1)
	}
	return m.cur, m.notify, false
}

func (w *wrappedTUN) shutdown() {
	if w == nil {
		return
	}
	close(w.stop)
	_ = w.dev.Close()
	w.wg.Wait()
}

func (m *multiTUN) pumpEvents(w *wrappedTUN) {
	defer w.wg.Done()
	ch := w.dev.Events()
	for {
		select {
		case ev, ok := <-ch:
			if !ok {
				return
			}
			select {
			case m.events <- ev:
			case <-w.stop:
				return
			}
		case <-w.stop:
			return
		}
	}
}

func (m *multiTUN) replace(dev tun.Device) {
	m.lifeMu.Lock()
	defer m.lifeMu.Unlock()

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		_ = dev.Close()
		return
	}
	old := m.cur
	w := &wrappedTUN{
		dev:  dev,
		stop: make(chan struct{}),
	}
	w.wg.Add(1)
	go m.pumpEvents(w)
	m.cur = w
	m.signalChangedLocked()
	m.mu.Unlock()

	old.shutdown()
}

func (m *multiTUN) detach() {
	m.lifeMu.Lock()
	defer m.lifeMu.Unlock()

	m.mu.Lock()
	old := m.cur
	m.cur = nil
	if !m.closed {
		m.signalChangedLocked()
	}
	m.mu.Unlock()

	old.shutdown()
}

func (m *multiTUN) File() *os.File {
	return nil
}

func (m *multiTUN) Read(bufs [][]byte, sizes []int, offset int) (int, error) {
	for {
		cur, changed, closed := m.acquire()
		if closed {
			return 0, os.ErrClosed
		}
		if cur == nil {
			<-changed
			continue
		}
		n, err := cur.dev.Read(bufs, sizes, offset)
		cur.wg.Done()
		if err != nil {
			select {
			case <-cur.stop:
				continue
			default:
				return n, err
			}
		}
		return n, nil
	}
}

func (m *multiTUN) Write(bufs [][]byte, offset int) (int, error) {
	cur, _, closed := m.acquire()
	if closed {
		return 0, os.ErrClosed
	}
	if cur == nil {
		// Drop packets cleanly while Android VpnService is being established.
		return len(bufs), nil
	}
	defer cur.wg.Done()
	n, err := cur.dev.Write(bufs, offset)
	if err != nil {
		select {
		case <-cur.stop:
			return len(bufs), nil
		default:
			return n, err
		}
	}
	return n, nil
}

func (m *multiTUN) MTU() (int, error) {
	cur, _, closed := m.acquire()
	if closed {
		return 0, os.ErrClosed
	}
	if cur == nil {
		return defaultAndroidMTU, nil
	}
	defer cur.wg.Done()
	return cur.dev.MTU()
}

func (m *multiTUN) Name() (string, error) {
	return "tun0", nil
}

func (m *multiTUN) Events() <-chan tun.Event {
	return m.events
}

func (m *multiTUN) BatchSize() int {
	return 1
}

func (m *multiTUN) Close() error {
	m.lifeMu.Lock()
	defer m.lifeMu.Unlock()

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil
	}
	m.closed = true
	old := m.cur
	m.cur = nil
	close(m.notify)
	m.mu.Unlock()

	old.shutdown()
	close(m.events)
	return nil
}
