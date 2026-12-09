//! Server events on their way to the overlay's thread. The queue is bounded: past it, ink and control
//! wait for room, and the tab's socket waits with them, so the tab's own send-buffer limits apply
//! instead of Glass's memory growing. A friend's pointer only matters where it is now, so its newest
//! move or leave replaces the one still waiting and never waits for room itself: a flood of them
//! can't fill the queue or hold up the socket.

use std::collections::VecDeque;
use std::sync::{Condvar, Mutex, MutexGuard};

use crate::board::Mark;
use crate::protocol::Inbound;
use crate::server::Event;

pub struct Inbox {
    state: Mutex<State>,
    room: Condvar,
    capacity: usize,
}

struct State {
    queue: VecDeque<Event>,
    closed: bool,
}

/// The friend a pointer event is about: connection, share generation and author.
fn pointer_of(event: &Event) -> Option<(u64, u32, &str)> {
    match event {
        Event::Message(conn, Inbound::Mark { generation, author, mark: Mark::Move { .. } | Mark::Leave, .. }) => {
            Some((*conn, *generation, author.as_str()))
        }
        _ => None,
    }
}

impl Inbox {
    pub fn new(capacity: usize) -> Self {
        Self { state: Mutex::new(State { queue: VecDeque::new(), closed: false }), room: Condvar::new(), capacity }
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Queues `event`, waiting for room unless it's a friend's pointer. A pointer replaces that
    /// friend's pointer still in the queue, and goes behind everything queued before it; with no room
    /// and nothing to replace it's dropped, and the friend's pointer idles out. Returns whether the
    /// event was queued.
    pub fn push(&self, event: Event) -> bool {
        let mut s = self.lock();
        if s.closed {
            return false;
        }
        if let Some(friend) = pointer_of(&event) {
            if let Some(i) = s.queue.iter().rposition(|e| pointer_of(e) == Some(friend)) {
                s.queue.remove(i);
            } else if s.queue.len() >= self.capacity {
                return false;
            }
            s.queue.push_back(event);
            return true;
        }
        while s.queue.len() >= self.capacity && !s.closed {
            s = self.room.wait(s).unwrap_or_else(|e| e.into_inner());
        }
        if s.closed {
            return false;
        }
        s.queue.push_back(event);
        true
    }

    /// The oldest event, if any.
    pub fn pop(&self) -> Option<Event> {
        let event = self.lock().queue.pop_front();
        if event.is_some() {
            self.room.notify_one();
        }
        event
    }

    /// The overlay's thread is gone: senders waiting for room give up, and nothing more is queued.
    pub fn close(&self) {
        let mut s = self.lock();
        s.closed = true;
        s.queue.clear();
        drop(s);
        self.room.notify_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::mpsc;
    use std::thread;
    use std::time::Duration;

    fn mark(conn: u64, author: &str, mark: Mark) -> Event {
        Event::Message(
            conn,
            Inbound::Mark {
                generation: 1,
                author: author.into(),
                name: String::new(),
                color: [0; 3],
                mark,
                glass_g: None,
            },
        )
    }

    fn moved(author: &str, x: f32) -> Event {
        mark(1, author, Mark::Move { x, y: 0.0 })
    }

    fn drain(inbox: &Inbox) -> Vec<Event> {
        std::iter::from_fn(|| inbox.pop()).collect()
    }

    #[test]
    fn a_friends_newest_pointer_replaces_the_one_waiting_and_goes_behind_what_came_before_it() {
        let inbox = Inbox::new(8);
        let down = mark(1, "a", Mark::Down { g: 1, x: 0.0, y: 0.0 });
        assert!(inbox.push(moved("a", 0.1)));
        assert!(inbox.push(moved("b", 0.1)));
        assert!(inbox.push(down.clone()));
        assert!(inbox.push(mark(1, "a", Mark::Leave)));
        assert!(inbox.push(moved("a", 0.3)));
        assert_eq!(drain(&inbox), vec![moved("b", 0.1), down, moved("a", 0.3)]);
    }

    #[test]
    fn alternating_moves_and_leaves_from_a_friend_take_one_place() {
        let inbox = Inbox::new(4);
        for i in 0..10_000 {
            let event = if i % 2 == 0 { moved("a", 0.5) } else { mark(1, "a", Mark::Leave) };
            assert!(inbox.push(event));
        }
        assert_eq!(drain(&inbox), vec![mark(1, "a", Mark::Leave)]);
    }

    #[test]
    fn pointers_of_other_connections_or_generations_are_separate() {
        let inbox = Inbox::new(8);
        inbox.push(moved("a", 0.1));
        inbox.push(mark(2, "a", Mark::Move { x: 0.2, y: 0.0 }));
        let mut later = moved("a", 0.3);
        if let Event::Message(_, Inbound::Mark { generation, .. }) = &mut later {
            *generation = 2;
        }
        inbox.push(later.clone());
        assert_eq!(drain(&inbox), vec![moved("a", 0.1), mark(2, "a", Mark::Move { x: 0.2, y: 0.0 }), later]);
    }

    #[test]
    fn a_full_queue_drops_a_new_friends_pointer_but_holds_ink_until_there_is_room() {
        let inbox = Arc::new(Inbox::new(2));
        inbox.push(Event::Connected(1));
        inbox.push(moved("a", 0.1));
        // Full: a pointer with nothing to replace is dropped; one that has, replaces.
        assert!(!inbox.push(moved("b", 0.1)));
        assert!(inbox.push(moved("a", 0.2)));

        let (done, pushed) = mpsc::channel();
        let sender = inbox.clone();
        let wipe = Event::Message(1, Inbound::Wipe { generation: 1 });
        let ink = wipe.clone();
        thread::spawn(move || done.send(sender.push(ink)).unwrap());
        assert!(pushed.recv_timeout(Duration::from_millis(100)).is_err(), "ink went past a full queue");
        assert_eq!(inbox.pop(), Some(Event::Connected(1)));
        assert_eq!(pushed.recv_timeout(Duration::from_secs(5)), Ok(true));
        assert_eq!(drain(&inbox), vec![moved("a", 0.2), wipe]);
    }

    #[test]
    fn closing_lets_a_waiting_sender_go() {
        let inbox = Arc::new(Inbox::new(1));
        inbox.push(Event::Connected(1));
        let (done, pushed) = mpsc::channel();
        let sender = inbox.clone();
        thread::spawn(move || done.send(sender.push(Event::Disconnected(1))).unwrap());
        thread::sleep(Duration::from_millis(20));
        inbox.close();
        assert_eq!(pushed.recv_timeout(Duration::from_secs(5)), Ok(false));
        assert!(!inbox.push(Event::Connected(2)));
        assert_eq!(inbox.pop(), None);
    }
}
