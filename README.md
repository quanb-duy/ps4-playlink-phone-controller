# PS4 PlayLink phone controller

Play **Knowledge is Power** and **That's You!** on PS4 with your phones, without the original apps.

The phone apps for these PlayLink games are gone from the app stores. This lets you play with any iPhone or Android phone
again. Phones need no app, only the browser.

| Game | Tried on a real PS4 |
|---|---|
| Knowledge is Power | Yes |
| Knowledge is Power: Decades | No, only against a simulated console |
| That's You! | Yes, a full evening with several phones |

## What you need

- A PS4 or PS5 with your own copy of the game
- A Mac, and its password
- An iPhone or Android phone for each player (up to 6)
- All of them on the **same Wi-Fi**

## Set up once

1. **Install Node.js.** Go to [nodejs.org](https://nodejs.org), download the version marked **LTS**, open the file and click through it.
2. **Get this project.** At the top of this page click the green **Code** button, then **Download ZIP**. Open the ZIP in your Downloads folder.

## Play

1. **TV:** start the game and stop on the screen that asks players to join.
2. **Mac:** press Cmd+Space, type `Terminal` and press Enter.
3. **Mac:** type `bash` and a **space**. Drag the file `play.sh` from the project folder into that window and press Enter.
4. **Mac:** type `1` or `2` to pick the game and press Enter. Then type your Mac password and press Enter. You won't see the password while you type; that is normal.
   If the Mac asks to allow connections, click **Allow**.
5. **Phones:** a page with a QR code opens on the Mac. Scan it with each phone's camera. If the phone shows a list, tap your PlayStation.

Keep the Mac open and awake while you play. To stop, click the Terminal window and press **Ctrl+C**.

### Sending the link to friends

Scanning the QR code is easiest. If you send the link in Messenger, WhatsApp or another chat instead:

- **Don't tap the link in the chat.** Copy it and paste it into Safari or Chrome.
- The chat app has its own small browser. If you open the game there and again in Safari, the game counts **two players**.
- Stay in the same browser for the whole game.
- The link works only on your Wi-Fi.

## If something goes wrong

| Problem | Do this |
|---|---|
| "Node.js is not installed" | Do setup step 1, then close Terminal and open it again |
| No QR code page opens | Copy the link ending in `/join` from Terminal into the Mac's browser |
| A phone can't open the page | Turn off mobile data and VPN on that phone and use the same Wi-Fi, not guest Wi-Fi. Type the whole link, including `http://` |
| No PlayStation found | Check that the PlayStation is on the same Wi-Fi and turn off any VPN on the Mac. If that doesn't help, [enter its address](#more-ways-to-start) |
| "The game did not answer" | On the PlayStation, press OPTIONS on the game, choose Close Application, open it again and wait on the join screen |
| "This Mac is blocking messages" | Use Apple's Terminal app, not another one |
| One person shows up twice, or no places are left | That person opened the game in two browsers. Leave the game in one of them, or press Ctrl+C and start again |
| A phone is frozen | Reload the page. It goes back into the game |
| "Another game script is still running" | Press Ctrl+C in the other Terminal window |
| Another device at home lost its internet | Press Ctrl+C. The script had borrowed that device's address |
| Everything is stuck | Press Ctrl+C, close the game on the PlayStation and start both again |

## More ways to start

In Terminal, type `cd` and a space, drag the project folder in and press Enter. Then:

| Command | Use it for |
|---|---|
| `bash play.sh thats-you` | Starting That's You! without the question |
| `bash play.sh knowledge-is-power` | Starting Knowledge is Power without the question |
| `bash play.sh thats-you 1` | One phone, no password |
| `bash play.sh thats-you 6 192.168.0.50` | When the PlayStation isn't found. Use its address from Settings > Network > View Connection Status |
| `LOG=1 bash play.sh thats-you` | Saving details of a problem in `last-game.log` |

The password is needed because the PlayStation accepts one player per network address. The script borrows spare
addresses for the other phones and gives them back when it ends.

**Windows and Linux:** `node dist/thats-you.mjs` or `node dist/knowledge-is-power.mjs` should work for one phone. This is untested.

## Privacy and safety

- Use it only on your home Wi-Fi. Names, photos and drawings are not encrypted, and anyone on the network can join.
- Nothing is sent to the internet. The relay cannot write files, start programs or read your other files.
- Nothing is saved on the Mac unless you use `LOG=1`. `last-game.log` then holds names and answers, so don't share it.
  Git ignores it. Each phone's browser remembers its player's name and a random id, and in That's You! also the selfie.

## Good to know

- Photo effects are picked after the photo is taken, because browsers only allow a live camera picture on https pages.
  They are new effects, not the original ones.
- In some That's You! questions the TV names a player, but the console does not tell the phones who it is. They show 👤 there.

## For developers

| Path | What it is |
|---|---|
| `play.sh` | Start script: checks the network, borrows addresses, starts the relay |
| `src/<game>/relay.mjs` | Passes messages between the phones (WebSocket) and the console (UDP) |
| `src/<game>/web/` | The phone page |
| `src/shared/` | Packet format, QR code page, chat app notice and photo effects |
| `dist/` | The built relays that `play.sh` runs. After editing `src/`, run `node build.mjs` |
| `test/` | Pretend consoles, for testing without a PlayStation |

## Credits and license

- Knowledge is Power is a trimmed and modified copy of
  [TotoBarbota/reverse-of-power-web-version](https://github.com/TotoBarbota/reverse-of-power-web-version)
  (commit `c5c51b3`), which derives from [synchrone/reverse-of-power](https://github.com/synchrone/reverse-of-power).
  Its icons and trivia facts come from there too. Changed in December 2026.
- That's You! is new. Its relay is based on the one above, and its message format was worked out by studying the original
  Android app. It includes none of that app's code or artwork.

This is an unofficial fan project, not connected to Sony, Wish Studios or the other makers of these games. Their names belong to their owners.

License: GPL-3.0, see `LICENSE`.
