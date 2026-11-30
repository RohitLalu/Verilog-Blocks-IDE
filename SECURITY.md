# Security Policy

## Supported Versions

Security fixes go into the latest release only. Update to it before reporting a problem.

| Version | Supported          |
| ------- | ------------------ |
| 2.2.x   | :white_check_mark: |
| < 2.2   | :x:                |

## Reporting a Vulnerability

Please report it privately: on this repository's **Security** tab, click **Report a vulnerability**. Don't open a
public issue for it.

Include the version, your operating system, what you did, and what happened. A short proof of concept helps.
You will get an answer in that report; if the problem is confirmed, the fix ships in the next release and the report
is published as a security advisory once the release is out, crediting you unless you ask otherwise.

## Scope and known limits

* The desktop app, the Docker server (`verilog-ide/server/`), and the tools bundled into the installers.
* By design, the Docker server has no login and must stay on `127.0.0.1` (see *Security notes* in the README). Reports
  that need it exposed to a network are out of scope.
* `prev_iter/` holds archived prototypes that are not built or shipped.
