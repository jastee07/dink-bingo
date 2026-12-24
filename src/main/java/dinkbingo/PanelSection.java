package dinkbingo;

/** The views of the last loaded board that the sidebar can switch between. */
enum PanelSection {

    TILES("Tiles"),
    ACTIVITY("Activity"),
    STANDINGS("Standings");

    private final String label;

    PanelSection(String label) {
        this.label = label;
    }

    @Override
    public String toString() {
        return label;
    }
}
