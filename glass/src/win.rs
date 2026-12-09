//! The Windows overlay. It isn't built yet, so `run` says so instead of listening for a tab it can't
//! draw for.

use std::io;
use std::net::{Ipv4Addr, TcpListener};
use std::os::windows::io::{AsRawSocket, FromRawSocket, OwnedSocket, RawSocket};

use windows_sys::Win32::Networking::WinSock as ws;

pub fn run(_: TcpListener, _: Vec<String>, _: Option<String>) -> Result<(), String> {
    Err("the Windows overlay isn't built yet".into())
}

/// Listens on 127.0.0.1:`port` with SO_EXCLUSIVEADDRUSE set before the bind, so no other program can
/// bind the same port beside Glass and receive the tab's connections in its place.
pub fn listen(port: u16) -> io::Result<TcpListener> {
    // std starts Winsock only on its own first socket call. WSAStartup counts its callers, so a second
    // start is harmless.
    let mut data = unsafe { std::mem::zeroed::<ws::WSADATA>() };
    let started = unsafe { ws::WSAStartup(0x202, &mut data) };
    if started != 0 {
        return Err(io::Error::from_raw_os_error(started));
    }
    let flags = ws::WSA_FLAG_OVERLAPPED | ws::WSA_FLAG_NO_HANDLE_INHERIT;
    let raw =
        unsafe { ws::WSASocketW(ws::AF_INET.into(), ws::SOCK_STREAM, ws::IPPROTO_TCP, std::ptr::null(), 0, flags) };
    if raw == ws::INVALID_SOCKET {
        return Err(last_error());
    }
    // SAFETY: `raw` is a socket this function just opened and nothing else owns.
    let socket = unsafe { OwnedSocket::from_raw_socket(raw as RawSocket) };
    let s = socket.as_raw_socket() as ws::SOCKET;
    let on: i32 = 1;
    let exclusive = unsafe {
        ws::setsockopt(s, ws::SOL_SOCKET, ws::SO_EXCLUSIVEADDRUSE, (&raw const on).cast(), size_of::<i32>() as i32)
    };
    check(exclusive)?;
    let address = ws::SOCKADDR_IN {
        sin_family: ws::AF_INET,
        sin_port: port.to_be(),
        sin_addr: ws::IN_ADDR { S_un: ws::IN_ADDR_0 { S_addr: u32::from(Ipv4Addr::LOCALHOST).to_be() } },
        sin_zero: [0; 8],
    };
    check(unsafe { ws::bind(s, (&raw const address).cast(), size_of::<ws::SOCKADDR_IN>() as i32) })?;
    // The backlog std uses.
    check(unsafe { ws::listen(s, 128) })?;
    Ok(TcpListener::from(socket))
}

fn check(result: i32) -> io::Result<()> {
    if result == ws::SOCKET_ERROR { Err(last_error()) } else { Ok(()) }
}

fn last_error() -> io::Error {
    io::Error::from_raw_os_error(unsafe { ws::WSAGetLastError() })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nothing_else_can_listen_on_glass_port() {
        let first = listen(0).unwrap();
        let port = first.local_addr().unwrap().port();
        assert!(listen(port).is_err());
        assert!(TcpListener::bind((Ipv4Addr::LOCALHOST, port)).is_err());
        assert!(TcpListener::bind((Ipv4Addr::UNSPECIFIED, port)).is_err());
    }
}
