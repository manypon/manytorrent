import base64
import json
import ipaddress
import re
import urllib.request
import queue
import sys
import threading
import time

import libtorrent as lt


def send(**message):
    print(json.dumps(message), flush=True)


def read_commands():
    for line in sys.stdin:
        commands.put(json.loads(line))
    commands.put({"op": "quit"})


def settings(options):
    port = options["torrentPort"]
    address = options.get("address") or "0.0.0.0"
    policy = 2 - options["secure"]
    config = dict(
        announce_to_all_trackers=options.get("trkAll", False),
        listen_interfaces=f"{address}:{port}", outgoing_interfaces=options.get("address") or "",
        enable_dht=bool(options["dht"]), enable_lsd=options["lsd"],
        enable_upnp=options["natUpnp"], enable_natpmp=options["natPmp"],
        enable_incoming_utp=options["utp"], enable_outgoing_utp=options["utp"],
        ignore_limits_on_local_network=False, anonymous_mode=options["anon"], in_enc_policy=policy, out_enc_policy=policy,
        download_rate_limit=max(0, options["downloadLimit"]),
        upload_rate_limit=max(0, options["uploadLimit"]),
        alert_mask=lt.alert.category_t.error_notification | lt.alert.category_t.storage_notification
                   | lt.alert.category_t.tracker_notification | lt.alert.category_t.status_notification
    )
    proxy = options.get("proxy")
    if proxy:
        config.update(proxy_hostname=proxy["host"], proxy_port=proxy["port"],
                      proxy_username=proxy["user"], proxy_password=proxy["pass"],
                      proxy_type=(3 if proxy["user"] else 2) if proxy["type"] == "socks5"
                      else (5 if proxy["user"] else 4),
                      proxy_peer_connections=True, proxy_tracker_connections=True,
                      proxy_hostnames=True)
    return config


def load_filter(source):
    if source.startswith(("https://", "http://")):
        if options.get("proxy"):
            raise ValueError("Для прокси выберите локальный файл списка блокировки")
        stream = urllib.request.urlopen(source, timeout=10)
    else:
        stream = open(source, "rb")
    rules = lt.ip_filter()
    count = 0
    with stream:
        for raw in stream:
            line = raw.decode("utf-8", "replace").split("#", 1)[0].strip()
            if not line:
                continue
            match = re.search(r"(\d+\.\d+\.\d+\.\d+)\s*-\s*(\d+\.\d+\.\d+\.\d+)", line)
            try:
                if match:
                    first, last = map(ipaddress.ip_address, match.groups())
                    if first > last:
                        continue
                else:
                    network = ipaddress.ip_network(line, strict=False)
                    first, last = network.network_address, network.broadcast_address
                rules.add_rule(str(first), str(last), 1)
                count += 1
            except ValueError:
                continue
    if not count:
        raise ValueError("Список блокировки пуст или имеет неизвестный формат")
    session.set_ip_filter(rules)


def add(command):
    opts = command["options"]
    if command.get("file"):
        params = lt.add_torrent_params()
        params.ti = lt.torrent_info(base64.b64decode(command["file"]))
        params.file_priorities = [0 if i in opts.get("skip", []) else 4
                                  for i in range(params.ti.num_files())]
        if opts.get("part"):
            files = params.ti.files()
            params.renamed_files = {i: files.file_path(i) + ".part" for i in range(files.num_files())}
    else:
        params = lt.parse_magnet_uri(command["magnet"])
    params.save_path = opts["path"]
    params.max_uploads = opts.get("uploads", -1)
    params.max_connections = limit
    params.flags &= ~(lt.torrent_flags.paused | lt.torrent_flags.auto_managed)
    if opts.get("preview"):
        params.flags |= lt.torrent_flags.upload_mode
    if opts.get("strategy") == "sequential":
        params.flags |= lt.torrent_flags.sequential_download
    if not options["utPex"]:
        params.flags |= lt.torrent_flags.disable_pex
    if options.get("tracker") is False:
        params.flags |= lt.torrent_flags.override_trackers
        params.trackers = []
    else:
        params.trackers = list(params.trackers) + opts.get("announce", [])
    handle = session.add_torrent(params)
    entries[command["id"]] = handle


def publish_metadata(key, handle):
    info = handle.torrent_file()
    files = info.files()
    torrent = lt.create_torrent(info).generate()
    trackers = [item["url"] for item in handle.trackers()]
    if trackers:
        torrent[b"announce"] = trackers[0].encode()
        torrent[b"announce-list"] = [[url.encode()] for url in trackers]
    data = lt.bencode(torrent)
    send(id=key, metadata=base64.b64encode(data).decode(), name=info.name(),
         length=info.total_size(), pieceLength=info.piece_length(),
         announce=trackers,
         files=[dict(path=files.file_path(i), length=files.file_size(i))
                for i in range(files.num_files())])
    ready.add(key)


def snapshot(key, handle):
    status = handle.status()
    if key not in ready and status.has_metadata:
        publish_metadata(key, handle)
    peers = []
    for peer in handle.get_peer_info():
        flags = peer.flags
        peers.append(dict(remoteAddress=peer.ip[0], remotePort=peer.ip[1], client=peer.client.decode("utf-8", "replace"),
                          down=peer.down_speed, up=peer.up_speed, downloaded=peer.total_download,
                          uploaded=peer.total_upload, pieces=list(peer.pieces),
                          peerChoking=bool(flags & peer.remote_choked),
                          amChoking=bool(flags & peer.choked),
                          amInterested=bool(flags & peer.interesting),
                          peerInterested=bool(flags & peer.remote_interested),
                          type="" if flags & peer.outgoing_connection else "Incoming"))
    send(id=key, progress=status.progress, downloaded=status.total_payload_download,
         uploaded=status.total_payload_upload, downloadSpeed=status.download_payload_rate,
         uploadSpeed=status.upload_payload_rate, numPeers=status.num_peers,
         done=status.is_finished, pieces=list(status.pieces), wires=peers,
         fileProgress=handle.file_progress() if status.has_metadata else [])


def process(command):
    global limit
    op = command["op"]
    key = command.get("id")
    if op == "add":
        add(command)
    elif op == "remove":
        handle = entries.pop(key, None)
        ready.discard(key)
        if handle:
            removing[key] = handle
            session.remove_torrent(handle)
        else:
            send(id=key, removed=True)
    elif op == "peer" and key in entries:
        entries[key].connect_peer((command["host"], command["port"]))
    elif op == "limits":
        session.apply_settings(command["settings"])
    elif op == "connections":
        limit = command["limit"]
        for handle in entries.values():
            handle.set_max_connections(limit)


def alerts():
    for alert in session.pop_alerts():
        if isinstance(alert, lt.torrent_removed_alert):
            for key, handle in list(removing.items()):
                if alert.handle == handle:
                    del removing[key]
                    send(id=key, removed=True)
        elif isinstance(alert, (lt.torrent_error_alert, lt.file_error_alert, lt.tracker_reply_alert)):
            for key, handle in entries.items():
                if handle == alert.handle:
                    if isinstance(alert, lt.tracker_reply_alert):
                        send(id=key, tracker=dict(announce=alert.url, incomplete=alert.num_peers))
                    else:
                        send(id=key, error=alert.message())


commands = queue.Queue()
entries = {}
ready = set()
removing = {}
options = json.loads(sys.stdin.readline())
limit = options["maxConns"]
session = lt.session(settings(options))
if options.get("blocklist"):
    try:
        load_filter(options["blocklist"])
    except (OSError, ValueError) as error:
        send(warning=f"Ошибка списка блокировки: {error}")
threading.Thread(target=read_commands, daemon=True).start()
send(started=True)
next_update = 0
while True:
    try:
        command = commands.get(timeout=0.05)
    except queue.Empty:
        command = None
    if command:
        if command["op"] == "quit":
            break
        try:
            process(command)
        except Exception as error:
            send(id=command.get("id"), error=str(error))
    alerts()
    if time.monotonic() >= next_update:
        for key, handle in entries.items():
            try:
                snapshot(key, handle)
            except (RuntimeError, ValueError, UnicodeError) as error:
                send(id=key, error=str(error))
        next_update = time.monotonic() + 0.25
