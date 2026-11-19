import { describe, expect, it } from "vitest";
import { HOST_MAX_AGE, ROOM_IDLE_MS, HostAttempts, RoomInvites, hostCookie, hostToken, isHost, parsePermanentRooms, parseRoomRequest, passphraseMatches, sameOrigin } from "../src/shared/host.ts";
import { newRoomId } from "../src/shared/protocol.ts";

describe("host sessions", () => {
  it("compares exact passphrases, including unicode and different lengths", async () => {
    expect(await passphraseMatches("cinéma", "cinéma")).toBe(true);
    expect(await passphraseMatches("cinema", "cinéma")).toBe(false);
    expect(await passphraseMatches("", "long secret")).toBe(false);
  });
  it("signs and verifies cookies, rejects tampering and rotation", async () => {
    const token = await hostToken("secret", 1000);
    expect(await isHost(`other=x; sr_host=${token}`, "secret", 2000)).toBe(true);
    expect(await isHost(`sr_host=${token.slice(0, -2)}00`, "secret", 2000)).toBe(false);
    expect(await isHost(`sr_host=${token}`, "rotated", 2000)).toBe(false);
    expect(await isHost(null, "secret")).toBe(false);
    expect(await isHost(null, "")).toBe(true);
  });
  it("expires at 90 days and rejects future expiry", async () => {
    const token = await hostToken("secret", 1000);
    expect(await isHost(`sr_host=${token}`, "secret", 1000 + HOST_MAX_AGE * 1000)).toBe(false);
    expect(await isHost(`sr_host=${await hostToken("secret", 5000)}`, "secret", 1000)).toBe(false);
  });
  it("uses secure HttpOnly Lax cookies except on HTTP loopback", () => {
    expect(hostCookie("t", new URL("https://example.com"))).toContain("; Secure");
    expect(hostCookie("t", new URL("http://localhost:9999"))).not.toContain("; Secure");
    expect(hostCookie("t", new URL("http://example.com"))).toContain("; Secure");
    expect(hostCookie("t", new URL("https://example.com"))).toContain("HttpOnly; SameSite=Lax");
  });
  it("requires exact origin and throttles attempts with expiry", () => {
    const url = new URL("https://example.com");
    expect(sameOrigin("https://example.com", url)).toBe(true);
    expect(sameOrigin(null, url)).toBe(false);
    expect(sameOrigin("http://example.com", url)).toBe(false);
    const attempts = new HostAttempts();
    for (let n = 0; n < 8; n++) expect(attempts.allow("ip", 0)).toBe(true);
    expect(attempts.allow("ip", 0)).toBe(false);
    expect(attempts.allow("ip", 60000)).toBe(true);
  });
});
describe("invite lifetime", () => {
  it("requires creation and survives until its idle deadline without members", () => {
    const invites = new RoomInvites(), id = newRoomId();
    expect(invites.exists(id, false, 0)).toBe(false);
    invites.create(id, 3, 0);
    expect(invites.exists(id, false, ROOM_IDLE_MS - 1)).toBe(true);
    expect(invites.exists(id, false, ROOM_IDLE_MS)).toBe(false);
  });
  it("keeps active rooms and refreshes the idle deadline on departure", () => {
    const invites = new RoomInvites(), id = newRoomId();
    invites.create(id, 3, 0);
    expect(invites.exists(id, true, ROOM_IDLE_MS + 1)).toBe(true);
    invites.touch(id, ROOM_IDLE_MS + 1);
    expect(invites.exists(id, false, ROOM_IDLE_MS * 2)).toBe(true);
    expect(invites.exists(id, false, ROOM_IDLE_MS * 2 + 1)).toBe(false);
  });
  it("remembers the seat count chosen at creation, through refreshes", () => {
    const invites = new RoomInvites(), id = newRoomId();
    expect(invites.seats(id)).toBeUndefined();
    invites.create(id, 7, 0);
    invites.touch(id, 1000);
    expect(invites.seats(id)).toBe(7);
  });
  it("keeps a permanent room forever, idle or not, until the host deletes it", () => {
    const invites = new RoomInvites(), id = newRoomId(), other = newRoomId();
    invites.create(id, 5, 0, true, "Friday games");
    invites.create(other, 3, 0);
    invites.touch(id, 10);
    invites.prune(() => false);
    expect(invites.exists(id, false, ROOM_IDLE_MS * 1000)).toBe(true);
    expect(invites.exists(other, false, ROOM_IDLE_MS * 1000)).toBe(false);
    expect(invites.permanent()).toEqual([{ id, seats: 5, name: "Friday games" }]);
    expect(invites.name(other)).toBeNull();
    expect(invites.remove(id)).toBe(true);
    expect(invites.exists(id, false, 0)).toBe(false);
    expect(invites.permanent()).toEqual([]);
  });
  it("restores permanent rooms saved before a restart", () => {
    const id = newRoomId();
    const saved = JSON.parse(JSON.stringify(new RoomInvites([{ id, seats: 4, name: "Movie night" }]).permanent()));
    const restarted = new RoomInvites(parsePermanentRooms(saved));
    expect(restarted.exists(id, false, ROOM_IDLE_MS * 1000)).toBe(true);
    expect(restarted.seats(id)).toBe(4);
    expect(restarted.isPermanent(id)).toBe(true);
    expect(restarted.name(id)).toBe("Movie night");
  });
});
describe("saved permanent rooms and room requests", () => {
  it("drops saved entries that aren't valid rooms", () => {
    const id = newRoomId();
    expect(parsePermanentRooms([{ id, seats: 4 }, { id: "nope", seats: 4 }, { id, seats: 99 }, null, "x"])).toEqual([{ id, seats: 4, name: null }]);
    expect(parsePermanentRooms({ id })).toEqual([]);
  });
  it("reads seats and the permanent flag, defaulting both", () => {
    expect(parseRoomRequest("")).toEqual({ seats: 3, permanent: false, name: null });
    expect(parseRoomRequest('{"seats":6,"permanent":true,"name":"  Friday\\n games "}')).toEqual({ seats: 6, permanent: true, name: "Friday games" });
    expect(parseRoomRequest('{"permanent":"yes","name":"x"}')).toEqual({ seats: 3, permanent: false, name: null });
    expect(parseRoomRequest('{"permanent":true,"name":"   "}')).toEqual({ seats: 3, permanent: true, name: null });
    expect(parseRoomRequest('{"seats":40}')).toBe("Seats must be a whole number from 2 to 10.");
    expect(parseRoomRequest("{")).toBe("Invalid JSON");
  });
});
