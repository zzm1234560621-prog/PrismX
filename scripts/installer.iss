#ifndef AppVersion
  #define AppVersion "1.0.0"
#endif

[Setup]
AppId={{9F4C6A81-5A42-4D53-9A7B-1F8B5E2C4D90}}
AppName=PrismX
AppVerName=PrismX {#AppVersion}
AppPublisher=PrismX
AppPublisherURL=https://github.com/zzm1234560621-prog/multiroute-browser
AppSupportURL=https://github.com/zzm1234560621-prog/multiroute-browser/issues
DefaultDirName={autopf}\PrismX
DefaultGroupName=PrismX
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=..\release
OutputBaseFilename=PrismX-Setup-{#AppVersion}-x64
SetupIconFile=..\docs\assets\prismx.ico
UninstallDisplayIcon={app}\PrismX.ico
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
CloseApplications=force

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "..\release\PrismX-win-x64\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\PrismX"; Filename: "{app}\PrismX.exe"; IconFilename: "{app}\PrismX.ico"
Name: "{autodesktop}\PrismX"; Filename: "{app}\PrismX.exe"; IconFilename: "{app}\PrismX.ico"; Tasks: desktopicon

[Run]
Filename: "{app}\PrismX.exe"; Description: "{cm:LaunchProgram,PrismX}"; Flags: nowait postinstall skipifsilent
